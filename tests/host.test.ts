import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { Context } from '@deepseek-ai/cordis'
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync, linkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../src/store.ts'
import { HarnessRunner } from '../src/host.ts'
import { assertObjectJsonSchema } from '@deepseek-ai/dsh-tools'
import { fixtureAgent } from './fixture-permissions.ts'

test('真实注册写工具在写入前拦截预算超限，同文件重写可用且下一轮重置', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'npc-host-budget-'))
  const store = new Store(join(dir, 'data'))
  let created!: (payload: any) => Promise<void>
  let round = 0
  const signal = new AbortController().signal
  const source = fixtureAgent('source', dir, { provider: 'test', model: 'test' })
  const root = fixtureAgent('root', dir)
  const ctx = {
    on(name: string, callback: typeof created) { if (name === 'agent/created') created = callback },
    llm: { listProviders: () => [{ id: 'test' }] },
    sessionController: { resolveAgent: async () => ({ agent: source }) },
    agents: { create: async () => ({ agent: root, dispose: async () => {} }) },
    subagents: {
      getProvider: () => ({ capabilities: { agentPreset: true, outputSchema: true }, inheritsParentContext: false }),
      startActivation: async (spec: any) => {
        const registered = new Map<string, any>()
        await created({ agent: { id: spec.childId, ctx: { on() {}, tools: {
          guard() {}, register(tool: any) { registered.set(tool.name, tool) },
        } } } })
        const write = registered.get('npc_write').execute
        if (++round === 1) {
          writeFileSync(join(dir, 'outside.txt'), '原始')
          linkSync(join(dir, 'outside.txt'), join(dir, 'linked.txt'))
          await assert.rejects(write({ path: 'linked.txt', content: '篡改' }, { signal }), /普通文件|硬链接/)
          assert.equal(readFileSync(join(dir, 'outside.txt'), 'utf8'), '原始')
          const results = await Promise.allSettled([
            write({ path: 'a.txt', content: '甲' }, { signal }),
            write({ path: 'b.txt', content: '乙' }, { signal }),
          ])
          assert.equal(results[0].status, 'fulfilled')
          assert.equal(results[1].status, 'rejected')
          assert.match((results[1] as PromiseRejectedResult).reason.message, /b_t=1/)
          assert.equal(existsSync(join(dir, 'b.txt')), false, '超限新增文件不得落盘')
          await write({ path: './a.txt', content: '甲修订' }, { signal })
          assert.equal(readFileSync(join(dir, 'a.txt'), 'utf8'), '甲修订')
        } else {
          await write({ path: 'b.txt', content: '乙' }, { signal })
          assert.equal(readFileSync(join(dir, 'b.txt'), 'utf8'), '乙')
        }
        return { childId: spec.childId, result: Promise.resolve({
          output: [{ type: 'text', text: '施工回奏' }], stopReason: 'completed',
        }), dispose: async () => {} }
      },
    },
  } as unknown as Context
  const runner = new HarnessRunner(ctx, store)
  try {
    const task = store.intake({ source: 'tool-budget', text: '预算测试', sessionId: 'source', cwd: dir })
    for (const attemptId of ['first', 'second']) await runner.run({
      taskId: task.id, attemptId, role: 'work', prompt: '施工', cwd: dir, scope: ['./a.txt', 'a.txt', 'b.txt', 'linked.txt'], budget: 1,
      signal, onStep() {}, onAccepted() {}, onOutput() {},
    })
    const writes = store.get(task.id).writes!
    assert.ok(writes.some(w => w.path === 'a.txt' && w.state === 'written' && w.beforeHash === null && w.afterHash))
    assert.ok(writes.some(w => w.path === './a.txt' && w.state === 'written' && w.beforeHash))
  } finally { await runner.dispose(); store.close(); rmSync(dir, { recursive: true }) }
})

for (const version of ['rc.1', 'rc.3', 'rc.5']) for (const modern of [false, true]) {
  test(`宿主 ${version} ${modern ? '新草案' : '历史合同'}激活接受父会话、独立 preset 与输出 schema，续办复用执行根`, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'npc-host-'))
    const store = new Store(dir)
    const parent = fixtureAgent('root', dir)
    const source = fixtureAgent('source', dir, { provider: 'test', model: 'test' })
    let creates = 0
    let disposals = 0
    let accepted = 0
    let outputs = 0
    const ctx = {
      on() {},
      llm: { listProviders: () => [{ id: 'test' }] },
      sessionController: { resolveAgent: async () => ({ agent: source }) },
      agents: { create: async () => {
        creates++
        return { agent: parent, dispose: async () => { disposals++ } }
      } },
      subagents: {
        getProvider: () => ({ capabilities: { agentPreset: true, outputSchema: true }, inheritsParentContext: false }),
        startActivation: async (spec: any) => {
          // 对应真实 SDK 的入口读取；rc.3 在此曾抛 undefined.id。
          const request = version === 'rc.1' ? spec.request : spec
          assert.equal(request.parent.id, parent.id)
          assert.equal(request.parent, parent)
          assert.equal(request.agentPreset, 'onenpc-empty')
          assert.equal(request.outputSchema.type, 'object')
          assertObjectJsonSchema(request.outputSchema)
          assert.equal('acceptance' in request.outputSchema.properties, !modern)
          assert.equal(request.maxDepth, 1)
          assert.equal(request.agentOptions.maxTokens, 8000)
          assert.equal(request.prompt[0].text, '判级')
          assert.equal(spec.delivery, 'caller')
          return {
            childId: spec.childId, messageId: `message-${spec.childId}`,
            result: Promise.resolve({ output: [{ type: 'text', text: '正文' }], structured: { kind: 'answer' }, stopReason: 'completed' }),
            dispose: async () => { disposals++ },
          }
        },
      },
    } as unknown as Context
    const runner = new HarnessRunner(ctx, store)
    try {
      const task = store.intake({ source: 'host-test', text: '测试', sessionId: 'source', cwd: dir })
      for (const attemptId of ['first', 'next']) {
        const current = store.get(task.id)
        store.save({ ...current, attempts: [...current.attempts, {
          id: attemptId, role: 'plan', input: '判级', round: 1, startAt: new Date().toISOString(),
          ...(modern ? { outputContract: 'draft-v1' as const } : {}),
        }] }, 'fixture-dispatch')
        const result = await runner.run({
          taskId: task.id, attemptId, role: 'plan', prompt: '判级', signal: new AbortController().signal, scope: [],
          onStep() {}, onAccepted(identity) { accepted++; assert.equal(identity.rootId, parent.id) },
          onOutput(result) { outputs++; assert.equal(result.output, '正文') },
        })
        assert.equal(result.childId, attemptId)
      }
      assert.equal(creates, 1)
      assert.equal(accepted, 2)
      assert.equal(outputs, 2)
      assert.equal(disposals, 2)
      await runner.dispose()
      assert.equal(disposals, 3)
    } finally { store.close(); rmSync(dir, { recursive: true }) }
  })
}

test('后代目录只认直属子会话，目录存在和冷态均不能证明精确释放', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'npc-host-catalog-'))
  const store = new Store(dir)
  let row: { kind: string; id: string; parentId: string; depth: number }
  const ctx = {
    on() {},
    agents: { get: () => undefined },
    subagents: { listDescendants: async (rootId: string) => {
      assert.equal(rootId, 'root')
      return [row]
    } },
  } as unknown as Context
  const runner = new HarnessRunner(ctx, store)
  try {
    const task = store.intake({ source: 'catalog-test', text: '恢复核对', sessionId: 'source' })
    const attempt = { id: 'attempt', childId: 'child', role: 'answer' as const, input: '核对',
      round: 1, startAt: new Date().toISOString(), state: 'unknown' as const }
    const current = store.save({ ...task, rootId: 'root', activeAttempt: attempt.id, attempts: [attempt] }, 'reserved')
    for (const candidate of [
      { kind: 'child', id: 'child', parentId: 'root', depth: 1 },
      { kind: 'child', id: 'child', parentId: 'other', depth: 2 },
      { kind: 'diagnostic', id: 'child', parentId: 'root', depth: 1 },
    ]) {
      row = candidate
      const result = await runner.reconcile(current, attempt, new AbortController().signal)
      assert.equal(result.catalogFound, candidate.kind === 'child' && candidate.depth === 1)
      assert.equal(result.termination, 'unknown')
      assert.equal(result.live, false)
    }
  } finally { await runner.dispose(); store.close(); rmSync(dir, { recursive: true }) }
})

test('重启后恢复执行根仍传入来源模型，不能只恢复会话身份', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'npc-host-resume-'))
  const store = new Store(dir)
  const route = { provider: 'source-provider', model: 'source-model', reasoningEffort: 'test-effort' }
  let model: unknown
  const parent = fixtureAgent('persisted-root', dir)
  const source = fixtureAgent('source', dir, route)
  const ctx = {
    on() {},
    llm: { listProviders: () => [{ id: route.provider }] },
    sessionController: { resolveAgent: async () => ({ agent: source }) },
    agents: { resume: async (options: any) => {
      assert.equal(options.resumeSessionId, parent.id)
      model = options.agentOptions
      return { agent: parent, dispose: async () => {} }
    } },
    subagents: {
      getProvider: () => ({ capabilities: { agentPreset: true, outputSchema: true }, inheritsParentContext: false }),
      startActivation: async (spec: any) => {
        assert.deepEqual(model, { ...route, maxTokens: 8000 }, '恢复根缺少模型，子会话将继承空配置')
        assert.equal(spec.parent, parent)
        return {
          childId: spec.childId, messageId: 'resumed-message',
          result: Promise.resolve({ output: [{ type: 'text', text: '恢复成功' }], stopReason: 'completed' }),
          dispose: async () => {},
        }
      },
    },
  } as unknown as Context
  const runner = new HarnessRunner(ctx, store)
  try {
    const task = store.intake({ source: 'resume-test', text: '续办', sessionId: 'source' })
    store.save({ ...task, rootId: parent.id }, 'root-reserved')
    const result = await runner.run({
      taskId: task.id, attemptId: 'after-restart', role: 'answer', prompt: '续办', scope: [],
      signal: new AbortController().signal, onStep() {}, onAccepted() {}, onOutput() {},
    })
    assert.equal(result.output, '恢复成功')
  } finally { await runner.dispose(); store.close(); rmSync(dir, { recursive: true }) }
})

test('来源提供方未注册时明确停办，不恢复执行根或派发子会话', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'npc-host-provider-'))
  const store = new Store(dir)
  const source = fixtureAgent('source', dir, { provider: 'missing', model: 'old-model' })
  const ctx = {
    on() {},
    llm: { listProviders: () => [{ id: 'available' }] },
    sessionController: { resolveAgent: async () => ({ agent: source }) },
    subagents: {
      getProvider: () => ({ capabilities: { agentPreset: true, outputSchema: true }, inheritsParentContext: false }),
      startActivation: async () => { assert.fail('不应派发到未注册提供方') },
    },
    agents: { resume: async () => { assert.fail('不应恢复执行根') } },
  } as unknown as Context
  const runner = new HarnessRunner(ctx, store)
  try {
    const task = store.intake({ source: 'provider-test', text: '测试', sessionId: 'source' })
    store.save({ ...task, rootId: 'existing' }, 'root-reserved')
    await assert.rejects(runner.run({
      taskId: task.id, attemptId: 'missing-provider', role: 'plan', prompt: '计划', scope: [],
      signal: new AbortController().signal, onStep() {}, onAccepted() {}, onOutput() {},
    }), /来源会话模型提供方未注册：missing.*重新选择可用模型/)
  } finally { await runner.dispose(); store.close(); rmSync(dir, { recursive: true }) }
})

test('激活已受理后入口抛错保留未知；模型或清理悬挂均有截止时间', { timeout: 1000 }, async () => {
  for (const mode of ['admission', 'result', 'dispose']) {
    const dir = mkdtempSync(join(tmpdir(), 'npc-host-timeout-'))
    const store = new Store(dir)
    let calls = 0
    const source = fixtureAgent('s', dir, { provider: 'p', model: 'm' })
    const root = fixtureAgent('root', dir)
    const ctx = {
      on() {}, llm: { listProviders: () => [{ id: 'p' }] },
      sessionController: { resolveAgent: async () => ({ agent: source }) },
      agents: { create: async () => ({ agent: root, dispose: async () => {} }) },
      subagents: {
        getProvider: () => ({ capabilities: { agentPreset: true, outputSchema: true }, inheritsParentContext: false }),
        startActivation: async (spec: any) => {
          calls++
          if (mode === 'admission') throw new Error('受理后响应丢失')
          return { childId: spec.childId,
            result: mode === 'result' ? new Promise(() => {}) : Promise.resolve({ output: [], stopReason: 'completed' }),
            dispose: () => mode === 'dispose' ? new Promise(() => {}) : Promise.resolve(),
          }
        },
      },
    } as unknown as Context
    const runner = new HarnessRunner(ctx, store)
    try {
      const task = store.intake({ source: mode, sessionId: 's', text: '测试' })
      await assert.rejects(runner.run({ taskId: task.id, attemptId: mode, role: 'answer', prompt: '测试', scope: [],
        signal: new AbortController().signal, timeoutMs: 20, onStep() {}, onAccepted() {}, onOutput() {},
      }), (error: any) => mode === 'result' ? /超时/.test(error.message) : error.unsettled === true)
      assert.equal(calls, 1)
    } finally { await runner.dispose(); store.close(); rmSync(dir, { recursive: true }) }
  }
})

test('来源会话解析悬挂也响应超时，尚未派发不应标未知受理', { timeout: 1000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'npc-source-timeout-'))
  const store = new Store(dir)
  const ctx = { on() {}, sessionController: { resolveAgent: () => new Promise(() => {}) },
    subagents: { getProvider: () => ({ capabilities: { agentPreset: true, outputSchema: true }, inheritsParentContext: false }) },
  } as unknown as Context
  const runner = new HarnessRunner(ctx, store)
  try {
    const task = store.intake({ source: 'source-timeout', sessionId: 's', text: '测试' })
    await assert.rejects(runner.run({ taskId: task.id, attemptId: 'a', role: 'answer', prompt: '测试', scope: [], timeoutMs: 20,
      signal: new AbortController().signal, onStep() {}, onAccepted() {}, onOutput() {},
    }), (e: any) => /超时/.test(e.message) && !e.unsettled)
    assert.equal(store.get(task.id).rootId, undefined)
  } finally { await runner.dispose(); store.close(); rmSync(dir, { recursive: true }) }
})
