import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { Context } from '@deepseek-ai/cordis'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import { Store } from '../src/store.ts'
import { HarnessRunner } from '../src/host.ts'
import type { Attempt } from '../src/domain.ts'
import { fixtureAgent } from './fixture-permissions.ts'

function fixture(disposeSucceeds = false) {
  const dir = mkdtempSync(join(tmpdir(), 'npc-recovery-'))
  let store = new Store(dir)
  const task = store.intake({ source: 'recovery', sessionId: 'source', text: 'recover' })
  const attempt: Attempt = { id: 'child', childId: 'child', messageId: 'message', role: 'answer',
    input: 'recover', round: 1, startAt: new Date().toISOString(), state: 'unknown' }
  store.save({ ...task, rootId: 'root', rootState: 'ready', activeAttempt: attempt.id, attempts: [attempt] }, 'dispatched')
  let disposals = 0
  const source = fixtureAgent('source', dir, { provider: 'p', model: 'm' })
  const root = fixtureAgent('root', dir)
  const ctx = {
    on() {}, llm: { listProviders: () => [{ id: 'p' }] },
    sessionController: { resolveAgent: async () => ({ agent: source }) },
    agents: { get: () => undefined, resume: async () => ({ agent: root, dispose: async () => {} }) },
    subagents: {
      listDescendants: async () => [],
      getProvider: () => ({ capabilities: { agentPreset: true, outputSchema: true }, inheritsParentContext: false }),
      startActivation: async () => ({ childId: 'child', messageId: 'message',
        result: Promise.resolve({ output: [{ type: 'text', text: 'saved' }], structured: { status: 'completed', remaining: [] }, stopReason: 'completed' }),
        dispose: async (): Promise<void> => { disposals++; if (!disposeSucceeds) throw new Error('dispose unavailable') },
      }),
    },
  }
  return {
    ctx, attempt, get store() { return store }, get disposals() { return disposals },
    restart() { store.close(); store = new Store(dir); return new HarnessRunner(ctx as unknown as Context, store) },
    task() { return store.get(task.id) },
    input() { return { taskId: task.id, attemptId: attempt.id, role: attempt.role, prompt: attempt.input,
      signal: new AbortController().signal, scope: [], onStep() {}, onAccepted() {}, onOutput() {} } },
    close() { store.close(); rmSync(dir, { recursive: true }) },
  }
}

test('结果先于台账回调独立落盘，重开真实台账恢复正文及结构化结果', async () => {
  const f = fixture(true)
  try {
    const runner = new HarnessRunner(f.ctx as unknown as Context, f.store)
    await assert.rejects(runner.run({ ...f.input(), onOutput() { throw new Error('projection failed') } }))
    assert.equal(f.task().attempts[0]!.output, undefined)
    const recovered = await f.restart().reconcile(f.task(), f.attempt, new AbortController().signal)
    assert.equal(recovered.termination, 'confirmed')
    assert.equal((recovered as any).result.output, 'saved')
    assert.deepEqual((recovered as any).result.structured, { status: 'completed', remaining: [] })
    assert.equal((recovered as any).result.stopReason, 'completed')
  } finally { f.close() }
})

test('回调抛错后独立新进程仍可从 journal 恢复', async () => {
  const f = fixture(true)
  try {
    await assert.rejects(new HarnessRunner(f.ctx as unknown as Context, f.store).run({
      ...f.input(), onAccepted() { throw new Error('acceptance projection failed') },
    }))
    const directory = f.store.directory
    f.store.close()
    const output = execFileSync(process.execPath, ['--input-type=module', '-e', `
      import { Store } from './src/store.ts'
      import { HarnessRunner } from './src/host.ts'
      const store = new Store(process.argv[1])
      try {
        const task = store.list()[0]
        const result = await new HarnessRunner({ on() {} }, store).reconcile(task, task.attempts[0], new AbortController().signal)
        console.log(JSON.stringify(result))
      } finally { store.close() }
    `, directory], { cwd: new URL('..', import.meta.url), encoding: 'utf8' })
    const result = JSON.parse(output)
    assert.equal(result.termination, 'confirmed')
    assert.equal(result.result.output, 'saved')
  } finally { f.close() }
})

test('失败结果只能留档，精确 dispose 成功才确认终止', async () => {
  const f = fixture()
  try {
    f.ctx.subagents.startActivation = async () => ({
      childId: 'child', messageId: 'message',
      result: Promise.resolve({ output: [{ type: 'text', text: 'failed' }], structured: { status: 'completed', remaining: [] }, stopReason: 'error' }),
      dispose: async () => {},
    })
    await assert.rejects(new HarnessRunner(f.ctx as unknown as Context, f.store).run(f.input()), /未完成/)
    const result = await f.restart().reconcile(f.task(), f.attempt, new AbortController().signal)
    assert.equal(result.termination, 'confirmed')
    assert.equal(result.evidence, 'activation-disposed')
    assert.equal(result.result?.stopReason, 'error')
  } finally { f.close() }
})

test('模型超时后的晚到结果与 dispose 成功仍持久保存', async () => {
  const f = fixture()
  let finish!: (value: any) => void
  let terminate!: () => void
  try {
    f.ctx.subagents.startActivation = async () => ({
      childId: 'child', messageId: 'message', result: new Promise(resolve => { finish = resolve }),
      dispose: () => new Promise(resolve => { terminate = resolve }),
    })
    await assert.rejects(new HarnessRunner(f.ctx as unknown as Context, f.store).run({ ...f.input(), timeoutMs: 10 }))
    finish({ output: [{ type: 'text', text: 'late' }], stopReason: 'error' })
    terminate()
    await new Promise(resolve => setImmediate(resolve))
    const result = await f.restart().reconcile(f.task(), f.attempt, new AbortController().signal)
    assert.equal(result.evidence, 'activation-disposed')
    assert.equal(result.result?.output, 'late')
  } finally { f.close() }
})

test('journal 的消息、输入和任务归属不匹配不能放行', async () => {
  const f = fixture(true)
  try {
    await new HarnessRunner(f.ctx as unknown as Context, f.store).run(f.input())
    const runner = f.restart()
    assert.equal((await runner.reconcile(f.task(), f.attempt, new AbortController().signal)).termination, 'confirmed')
    for (const patch of [{ messageId: 'other' }, { input: 'other' }, { childId: 'other' }, { round: 2 }, { startAt: 'other' }]) {
      const attempt = { ...f.attempt, ...patch }
      f.store.save({ ...f.task(), attempts: [attempt] }, 'changed')
      assert.equal((await runner.reconcile(f.task(), attempt, new AbortController().signal)).termination, 'unknown')
    }
  } finally { f.close() }
})

test('受理响应超时后返回的精确 activation 仍保存结果并终止，不盲目重派', async () => {
  const f = fixture()
  let accept!: (value: any) => void
  let disposed = false
  try {
    f.ctx.subagents.startActivation = () => new Promise(resolve => { accept = resolve })
    const runner = new HarnessRunner(f.ctx as unknown as Context, f.store)
    await assert.rejects(runner.run({ ...f.input(), timeoutMs: 10 }), /受理状态未知/)
    accept({ childId: 'child', messageId: 'message',
      result: Promise.resolve({ output: [{ type: 'text', text: 'late acceptance' }], stopReason: 'error' }),
      dispose: async () => { disposed = true },
    })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(disposed, true)
    const result = await f.restart().reconcile(f.task(), f.attempt, new AbortController().signal)
    assert.equal(result.evidence, 'activation-disposed')
    assert.equal(result.result?.output, 'late acceptance')
    await assert.rejects(f.restart().run(f.input()), /禁止重派/)
  } finally { f.close() }
})

test('catalog 缺失、冷态缺失和伪造 confirmed 均不能证明终止', async () => {
  const f = fixture()
  try {
    const runner = new HarnessRunner(f.ctx as unknown as Context, f.store)
    const attempt = { ...f.attempt, termination: 'confirmed' as const }
    const recovered = await runner.reconcile({ ...f.task(), attempts: [attempt] }, attempt, new AbortController().signal)
    assert.equal(recovered.termination, 'unknown')
  } finally { f.close() }
})

test('journal 损坏的终止标记或结果字段不能解除未知执行', async () => {
  const f = fixture(true)
  try {
    await new HarnessRunner(f.ctx as unknown as Context, f.store).run(f.input())
    const db = new DatabaseSync(join(f.store.directory, 'recovery.sqlite'))
    try {
      const row = db.prepare('SELECT body FROM executions').get() as { body: string }
      const original = JSON.parse(row.body)
      for (const patch of [
        { disposed: 'confirmed', result: undefined },
        { result: { ...original.result, stopReason: 42 } },
        { result: { ...original.result, rootId: 'other' } },
      ]) {
        db.prepare('UPDATE executions SET body=?').run(JSON.stringify({ ...original, ...patch }))
        const result = await new HarnessRunner(f.ctx as unknown as Context, f.store).reconcile(f.task(), f.attempt, new AbortController().signal)
        assert.equal(result.termination, 'unknown')
      }
    } finally { db.close() }
  } finally { f.close() }
})

function rawLog() {
  const data = [
    ['subagent/descriptor', { version: 1, mode: 'one-shot', provider: 'spawn' }],
    ['agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [{ id: 'message', role: 'user', content: [{ type: 'text', text: 'recover' }] }] }],
    ['turn/start', { turn: 1 }],
    ['agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 1, inserted: [] }],
    ['step/start', { turn: 1, step: 1 }],
    ['user/message', { id: 'message', role: 'user', content: [{ type: 'text', text: 'recover' }] }],
    ['assistant/message', { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'persisted' }] }, stream: [] }],
    ['step/end', { turn: 1, step: 1 }],
    ['turn/end', { turn: 1, reason: { kind: 'completed' } }],
  ]
  return data.map(([type, data], seq) => ({ type, data, seq, time: seq }))
}

test('精确只读 SDK completed 仅恢复结果，不能证明 activation 释放', async () => {
  const f = fixture()
  let closed = 0
  try {
    const ctx = { ...f.ctx, sessionPersistence: { open: async (id: string, access: string) => {
      assert.equal(id, 'child'); assert.equal(access, 'read')
      return { id, header: { id, parentSession: 'root', origin: 'subagent' }, inheritedEventCount: 0,
        read: async () => ({ events: rawLog() }), close: async () => { closed++ } }
    } } }
    const recovered = await new HarnessRunner(ctx as unknown as Context, f.store).reconcile(f.task(), f.attempt, new AbortController().signal)
    assert.equal(recovered.termination, 'unknown')
    assert.equal(recovered.evidence, 'session-completed')
    assert.equal((recovered as any).result.output, 'persisted')
    assert.equal(closed, 1)
  } finally { f.close() }
})

test('受理回调未保存 messageId 时仅用 journal 中精确消息读取 SDK', async () => {
  const f = fixture()
  try {
    const attempt = { ...f.attempt, messageId: undefined }
    f.store.save({ ...f.task(), attempts: [attempt] }, 'reserved')
    f.ctx.subagents.startActivation = async () => ({
      childId: 'child', messageId: 'message', result: Promise.reject(new Error('result lost')),
      dispose: async () => { throw new Error('unknown disposal') },
    })
    await assert.rejects(new HarnessRunner(f.ctx as unknown as Context, f.store).run({
      ...f.input(), onAccepted() { throw new Error('acceptance projection failed') },
    }))
    const ctx = { ...f.ctx, sessionPersistence: { open: async () => ({
      id: 'child', header: { id: 'child', parentSession: 'root', origin: 'subagent' }, inheritedEventCount: 0,
      read: async () => ({ events: rawLog() }), close: async () => {},
    }) } }
    const result = await new HarnessRunner(ctx as unknown as Context, f.store).reconcile(f.task(), attempt, new AbortController().signal)
    assert.equal(result.termination, 'unknown')
    assert.equal(result.evidence, 'session-completed')
    assert.equal(result.result?.messageId, 'message')
  } finally { f.close() }
})

test('未闭合、补写中断、错误消息或父归属不符的 SDK 日志不放行', async () => {
  const f = fixture()
  try {
    for (const mode of ['open', 'interrupted', 'message', 'parent', 'read-error']) {
      const events = rawLog()
      if (mode === 'open') events.pop()
      if (mode === 'interrupted') events.at(-1)!.data = { turn: 1, reason: { kind: 'interrupted' } }
      if (mode === 'message') events[5]!.data = { id: 'other', role: 'user', content: [] }
      let closed = 0
      const ctx = { ...f.ctx, sessionPersistence: { open: async () => ({
        id: 'child', header: { id: 'child', parentSession: mode === 'parent' ? 'other' : 'root', origin: 'subagent' },
        inheritedEventCount: 0, read: async () => { if (mode === 'read-error') throw new Error('unavailable'); return { events } },
        close: async () => { closed++ },
      }) } }
      const recovered = await new HarnessRunner(ctx as unknown as Context, f.store).reconcile(f.task(), f.attempt, new AbortController().signal)
      assert.equal(recovered.termination, 'unknown', mode)
      assert.equal(closed, 1)
    }
  } finally { f.close() }
})

test('只恢复成功直调且满足角色 schema 的持久化 structured_output', async () => {
  const f = fixture()
  try {
    const attempt = { ...f.attempt, role: 'work' as const }
    f.store.save({ ...f.task(), attempts: [attempt] }, 'work')
    for (const mode of ['valid', 'with-write', 'tool-error', 'schema', 'nested', 'ambiguous']) {
      const events = rawLog() as any[]
      events.splice(7, 0,
        { type: 'tool/call', data: { turn: 1, step: 1, callId: 'capture', name: 'structured_output',
          arguments: JSON.stringify(mode === 'schema' ? {} : { status: 'completed', remaining: [] }) } },
        { type: 'tool/result', data: { turn: 1, step: 1, message: { toolCallId: 'capture', isError: mode === 'tool-error', content: [{ type: 'text', text: 'Structured output recorded.' }] } } },
      )
      if (mode === 'nested') events[7].data.name = 'run_code'
      if (mode === 'ambiguous') events.splice(8, 0, { ...events[7] })
      if (mode === 'with-write') events.splice(7, 0,
        { type: 'tool/call', data: { turn: 1, step: 1, callId: 'write', name: 'npc_write', arguments: '{}' } },
        { type: 'tool/result', data: { turn: 1, step: 1, message: { toolCallId: 'write', content: [] } } },
      )
      events.forEach((e, seq) => { e.seq = seq })
      const ctx = { ...f.ctx, sessionPersistence: { open: async () => ({
        id: 'child', header: { id: 'child', parentSession: 'root', origin: 'subagent' }, inheritedEventCount: 0,
        read: async () => ({ events }), close: async () => {},
      }) } }
      const result = await new HarnessRunner(ctx as unknown as Context, f.store).reconcile(f.task(), attempt, new AbortController().signal)
      const valid = mode === 'valid' || mode === 'with-write'
      assert.equal(result.termination, 'unknown', mode)
      if (valid) assert.deepEqual(result.result?.structured, { status: 'completed', remaining: [] })
      else assert.equal(result.result, undefined, mode)
    }
  } finally { f.close() }
})

test('completed 正文落盘但 dispose 失败仍未知，不能用结果代替终止证据', async () => {
  const f = fixture()
  try {
    const runner = new HarnessRunner(f.ctx as unknown as Context, f.store)
    await assert.rejects(runner.run(f.input()), /终止未确认/)
    assert.equal(f.disposals, 1)
    const result = await f.restart().reconcile(f.task(), f.attempt, new AbortController().signal)
    assert.equal(result.termination, 'unknown')
    assert.equal(result.evidence, undefined)
    assert.equal(result.result?.output, 'saved')
    assert.equal(result.result?.stopReason, 'completed')
  } finally { f.close() }
})
