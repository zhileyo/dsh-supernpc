import assert from 'node:assert/strict'
import { test } from 'node:test'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { HarnessRunner } from '../src/host.ts'
import { Store } from '../src/store.ts'
import { RecoveryJournal } from '../src/recovery.ts'
import { requestCancellation } from '../src/execution-control.ts'
import type { Task } from '../src/domain.ts'
import { fixtureAgent } from './fixture-permissions.ts'

async function fixture() {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'host-cancel-'))
  // 原 owner 持有真实 HarnessRunner 和 activation 闭包；移交台账锁不关闭控制桥。
  const owner = spawn(process.execPath, ['--input-type=module', '-e', `
    import { Store } from './src/store.ts'
    import { HarnessRunner } from './src/host.ts'
    import { fixtureAgent } from './tests/fixture-permissions.ts'
    const store = new Store(process.argv[1])
    const activations = new Map()
    const source = fixtureAgent('source', process.argv[1], { provider: 'p', model: 'm' })
    const roots = new Map()
    let starts = 0
    const ctx = {
      on() {}, llm: { listProviders: () => [{ id: 'p' }] },
      sessionController: { resolveAgent: async () => ({ agent: source }) },
      agents: { create: async ({ sessionId }) => {
        if (!roots.has(sessionId)) roots.set(sessionId, fixtureAgent(sessionId, process.argv[1]))
        return { agent: roots.get(sessionId), dispose: async () => {} }
      } },
      subagents: {
        getProvider: () => ({ capabilities: { agentPreset: true, outputSchema: true }, inheritsParentContext: false }),
        startActivation: async spec => {
          starts++
          const state = { calls: 0, allowed: false, released: false }
          activations.set(spec.childId, state)
          return {
            childId: spec.childId, messageId: 'message-' + spec.childId,
            result: new Promise(resolve => { state.finish = resolve }),
            dispose: async () => {
              state.calls++
              if (!state.allowed) throw new Error('owner disposal temporarily unavailable')
              process.send({ kind: 'disposing', childId: spec.childId })
              await new Promise(resolve => { state.release = resolve })
              state.released = true
            },
          }
        },
      },
    }
    const runner = new HarnessRunner(ctx, store)
    const ids = []
    for (const childId of ['exact', 'sibling']) {
      const task = store.intake({ source: childId, sessionId: 'source', text: 'cancel test' })
      const attempt = { id: childId, childId, messageId: 'message-' + childId, role: 'answer',
        input: 'cancel test', round: 1, startAt: new Date().toISOString(), state: 'unknown' }
      store.save({ ...task, activeAttempt: childId, attempts: [attempt] }, 'reserved')
      try {
        await runner.run({ taskId: task.id, attemptId: childId, role: 'answer', prompt: attempt.input,
          signal: new AbortController().signal, scope: [],
          onStep() {}, onAccepted() { throw new Error('projection unavailable') }, onOutput() {},
        })
        throw new Error('run unexpectedly succeeded')
      } catch (error) { if (!error.unsettled) throw error }
      ids.push(task.id)
    }
    store.close()
    process.on('message', async command => {
      try {
        const state = activations.get(command.childId)
        if (command.kind === 'allow') state.allowed = true
        if (command.kind === 'release') state.release()
        if (command.kind === 'late') {
          state.finish({ output: [{ type: 'text', text: 'late-' + command.childId }], stopReason: 'completed' })
          await new Promise(resolve => setImmediate(resolve))
        }
        if (command.kind === 'close') {
          await runner.dispose()
          process.disconnect()
          return
        }
        process.send({ kind: 'ack', command: command.kind, starts,
          states: [...activations].map(([childId, value]) => ({ childId, calls: value.calls, released: value.released })) })
      } catch (error) { console.error(error); process.exitCode = 1; process.disconnect() }
    })
    process.send({ kind: 'ready', ids, pid: process.pid })
  `, directory], { cwd: new URL('..', import.meta.url), stdio: ['ignore', 'pipe', 'pipe', 'ipc'] })
  const exited = once(owner, 'exit')
  let errors = ''
  assert.ok(owner.stderr)
  owner.stderr.on('data', chunk => { errors += chunk.toString() })
  type Message = {
    kind: string; command?: string; childId?: string; ids?: string[]; pid?: number; starts?: number
    states?: { childId: string; calls: number; released: boolean }[]
  }
  const messages: Message[] = []
  const waiters = new Set<() => void>()
  owner.on('message', (message: Message) => { messages.push(message); for (const wake of waiters) wake() })
  const receive = (kind: string, command?: string): Promise<Message> => new Promise((resolve, reject) => {
    const timer = setTimeout(() => { waiters.delete(check); reject(new Error(`owner ${kind} timeout: ${errors}`)) }, kind === 'ready' ? 15_000 : 4000)
    const check = () => {
      const index = messages.findIndex(m => m.kind === kind && (command === undefined || m.command === command))
      if (index < 0) return
      clearTimeout(timer)
      waiters.delete(check)
      resolve(messages.splice(index, 1)[0]!)
    }
    waiters.add(check)
    check()
  })
  let store: Store | undefined
  let runner: HarnessRunner | undefined
  const close = async () => {
    await runner?.dispose()
    store?.close()
    if (owner.connected) owner.send({ kind: 'close' })
    const timer = setTimeout(() => owner.kill(), 4000)
    try {
      const [code, signal] = await exited
      assert.equal(code, 0, `owner ${signal}: ${errors}`)
    } finally { clearTimeout(timer); rmSync(directory, { recursive: true, force: true }) }
  }
  try {
    const ready = await receive('ready')
    assert.notEqual(ready.pid, process.pid)
    store = new Store(directory)
    // 冷 caller 的任何新派、resume、来源模型解析都会使测试失败。
    const forbidden = () => { assert.fail('取消或对账不得创建、恢复或派发会话') }
    const ctx = { on() {}, agents: { get: () => undefined, create: forbidden, resume: forbidden },
      sessionController: { resolveAgent: forbidden },
      subagents: { listDescendants: async () => [], startActivation: forbidden, getProvider: forbidden } }
    runner = new HarnessRunner(ctx as unknown as Context, store)
    const exact = () => store!.get(ready.ids![0]!)
    const sibling = () => store!.get(ready.ids![1]!)
    const journal = new RecoveryJournal(directory)
    const entry = () => journal.read(exact(), exact().attempts[0]!)!
    const command = async (kind: string, childId = 'exact') => {
      owner.send({ kind, childId })
      return receive('ack', kind)
    }
    const authorize = () => {
      const task = exact()
      return store!.save({ ...task, cancellation: { attemptId: task.activeAttempt!, at: new Date().toISOString() } }, 'cancel-requested')
    }
    return { store, runner, exact, sibling, journal, entry, command, receive, authorize, close, owner }
  } catch (error) { await close(); throw error }
}

test('HarnessRunner 跨进程 HMAC 精确取消：原 owner 存活、兄弟不取消、不新派、晚到正文独立落盘', { timeout: 15_000 }, async () => {
  const f = await fixture()
  try {
    const control = f.entry().control!
    for (const field of ['taskId', 'attemptId', 'rootId', 'childId', 'messageId', 'epoch'] as const) {
      const identity = { ...control.identity, [field]: field === 'epoch' ? randomUUID() : 'wrong' }
      assert.equal((await requestCancellation(control.endpoint, identity, AbortSignal.timeout(2000))).termination, 'unknown', field)
    }
    assert.equal((await requestCancellation({ ...control.endpoint, secret: '0'.repeat(64) },
      control.identity, AbortSignal.timeout(2000))).termination, 'unknown')
    assert.equal((await f.runner.cancel(f.exact(), f.exact().attempts[0]!, AbortSignal.timeout(2000))).termination, 'unknown')
    const before = await f.command('allow')
    assert.equal(before.starts, 2)
    assert.deepEqual(before.states?.map(s => s.calls), [1, 1])
    const task = f.authorize()
    const pending = f.runner.cancel(task, task.attempts[0]!, AbortSignal.timeout(3000))
    await f.receive('disposing')
    assert.equal(f.entry().disposed, undefined, 'dispose 尚未释放不能持久 confirmed')
    await f.command('release')
    const result = await pending
    assert.equal(result.termination, 'confirmed')
    assert.equal(result.evidence, 'activation-disposed')
    assert.equal(result.result, undefined, '不能在晚到结果前补造正文')
    assert.equal(f.entry().disposed, true)
    assert.equal(f.journal.read(f.sibling(), f.sibling().attempts[0]!)!.disposed, undefined)
    process.kill(f.owner.pid!, 0)
    const after = await f.command('late')
    assert.equal(after.starts, 2)
    assert.deepEqual(after.states?.map(s => s.calls), [2, 1])
    assert.deepEqual(after.states?.map(s => s.released), [true, false])
    const recovered = await f.runner.reconcile(f.exact(), f.exact().attempts[0]!, AbortSignal.timeout(2000))
    assert.equal(recovered.termination, 'confirmed')
    assert.equal(recovered.result?.output, 'late-exact')
    assert.equal(recovered.result?.stopReason, 'completed')
    assert.equal((await f.runner.reconcile(f.sibling(), f.sibling().attempts[0]!, AbortSignal.timeout(2000))).termination, 'unknown')
  } finally { await f.close() }
})

test('正常收尾与控制桥取消共用在途 dispose，不重复调用 SDK', async () => {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'host-dispose-'))
  const store = new Store(directory)
  let calls = 0
  let release!: () => void
  let entered!: () => void
  const disposing = new Promise<void>(resolve => { entered = resolve })
  const initial = store.intake({ source: 'dispose', text: 'answer', sessionId: 's' })
  const attempt = { id: 'exact', childId: 'exact', messageId: 'message', role: 'answer' as const,
    input: 'answer', round: 1, startAt: new Date().toISOString(), state: 'unknown' as const }
  store.save({ ...initial, rootId: 'root', rootState: 'ready', activeAttempt: attempt.id, attempts: [attempt] }, 'fixture')
  const source = fixtureAgent('s', directory, { provider: 'p', model: 'm' })
  const root = fixtureAgent('root', directory)
  const ctx = { on() {}, llm: { listProviders: () => [{ id: 'p' }] },
    sessionController: { resolveAgent: async () => ({ agent: source }) },
    agents: { resume: async () => ({ agent: root, dispose: async () => {} }) },
    subagents: {
      getProvider: () => ({ capabilities: { agentPreset: true, outputSchema: true }, inheritsParentContext: false }),
      startActivation: async () => ({ childId: 'exact', messageId: 'message',
        result: Promise.resolve({ output: [{ type: 'text', text: 'saved' }], stopReason: 'completed' }),
        dispose: async () => { calls++; entered(); await new Promise<void>(resolve => { release = resolve }) },
      }),
    },
  } as unknown as Context
  const runner = new HarnessRunner(ctx, store)
  try {
    const run = runner.run({ taskId: initial.id, attemptId: attempt.id, role: 'answer', prompt: attempt.input,
      signal: new AbortController().signal, scope: [], onStep() {}, onAccepted() {}, onOutput() {} })
    await disposing
    const journal = new RecoveryJournal(directory)
    const control = journal.read(store.get(initial.id), attempt)!.control!
    const cancellation = requestCancellation(control.endpoint, control.identity, AbortSignal.timeout(2000))
    assert.equal(calls, 1)
    release()
    assert.equal((await cancellation).termination, 'confirmed')
    assert.equal((await run).output, 'saved')
    assert.equal(calls, 1)
  } finally { await runner.dispose(); store.close(); rmSync(directory, { recursive: true, force: true }) }
})

test('HarnessRunner 取消释放后首次落账失败，重连仅重试回执且正常收尾不重复释放', async t => {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'host-journal-retry-'))
  const store = new Store(directory)
  let calls = 0
  let journals = 0
  let accepted!: () => void
  let finish!: (value: { output: { type: 'text'; text: string }[]; stopReason: 'completed' }) => void
  const started = new Promise<void>(resolve => { accepted = resolve })
  const result = new Promise<{ output: { type: 'text'; text: string }[]; stopReason: 'completed' }>(resolve => { finish = resolve })
  const initial = store.intake({ source: 'journal-retry', text: 'answer', sessionId: 's' })
  const attempt = { id: 'exact', childId: 'exact', messageId: 'message', role: 'answer' as const,
    input: 'answer', round: 1, startAt: new Date().toISOString(), state: 'unknown' as const }
  store.save({ ...initial, rootId: 'root', rootState: 'ready', activeAttempt: attempt.id, attempts: [attempt] }, 'fixture')
  const source = fixtureAgent('s', directory, { provider: 'p', model: 'm' })
  const root = fixtureAgent('root', directory)
  const ctx = { on() {}, llm: { listProviders: () => [{ id: 'p' }] },
    sessionController: { resolveAgent: async () => ({ agent: source }) },
    agents: { resume: async () => ({ agent: root, dispose: async () => {} }) },
    subagents: {
      getProvider: () => ({ capabilities: { agentPreset: true, outputSchema: true }, inheritsParentContext: false }),
      startActivation: async () => ({ childId: 'exact', messageId: 'message', result,
        dispose: async () => { calls++ },
      }),
    },
  } as unknown as Context
  const runner = new HarnessRunner(ctx, store)
  const journal = runner['journal']
  const disposed = journal.disposed.bind(journal)
  t.mock.method(journal, 'disposed', (...args: Parameters<typeof disposed>) => {
    journals++
    if (journals === 1) throw new Error('transient journal failure')
    disposed(...args)
  })
  const run = runner.run({ taskId: initial.id, attemptId: attempt.id, role: 'answer', prompt: attempt.input,
    signal: new AbortController().signal, scope: [], onStep() {}, onAccepted() { accepted() }, onOutput() {} })
  void run.catch(() => {})
  try {
    await started
    const control = journal.read(store.get(initial.id), attempt)!.control!
    const cancel = () => requestCancellation(control.endpoint, control.identity, AbortSignal.timeout(2000))
    assert.equal((await cancel()).termination, 'unknown')
    assert.equal(journal.read(store.get(initial.id), attempt)!.disposed, undefined)
    assert.equal(calls, 1)
    assert.equal(journals, 1)
    const retries = await Promise.all(Array.from({ length: 8 }, cancel))
    assert.ok(retries.every(retry => retry.termination === 'confirmed'), '落账失败后精确重连应确认终止')
    assert.equal(journal.read(store.get(initial.id), attempt)!.disposed, true)
    assert.equal(journals, 2, '并发重连合并为一次持久回调重试')
    assert.equal((await cancel()).termination, 'confirmed')
    assert.equal(journals, 2, '已确认的重连复用回执')
    finish({ output: [{ type: 'text', text: 'saved' }], stopReason: 'completed' })
    assert.equal((await run).output, 'saved')
    assert.equal(calls, 1, '重连和正常收尾都不再次释放 SDK')
  } finally {
    finish({ output: [{ type: 'text', text: 'saved' }], stopReason: 'completed' })
    await run.catch(() => {})
    await runner.dispose()
    store.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

for (const api of ['cancel', 'reconcile'] as const) {
  for (const mode of ['active', 'root', 'attempt', 'authorization', 'abort'] as const) {
    test(`HarnessRunner ${api} 等待原 owner dispose 期间 ${mode} 变化不得放行`, { timeout: 10_000 }, async () => {
      const f = await fixture()
      try {
        await f.command('allow')
        const task = f.authorize()
        const abort = new AbortController()
        const pending = f.runner[api](task, task.attempts[0]!, abort.signal)
        await f.receive('disposing')
        const current = f.exact()
        const patch: Partial<Task> = mode === 'active' ? { activeAttempt: undefined }
          : mode === 'root' ? { rootId: 'replacement-root' }
          : mode === 'attempt' ? { attempts: [{ ...current.attempts[0]!, state: 'settled' }] }
          : mode === 'authorization' ? { cancellation: undefined } : {}
        if (mode === 'abort') abort.abort(new Error('caller stopped'))
        else f.store.save({ ...current, ...patch }, 'ownership-changed')
        await f.command('release')
        const result = await pending
        assert.equal(result.termination, 'unknown', mode)
        assert.equal(result.result, undefined, '归属已变化，不返回旧执行结果')
        // 物理释放仍留在原执行 journal；unknown 不是撤销 owner 的实际 dispose。
        const original = { ...task, attempts: [task.attempts[0]!] }
        await f.command('late')
        assert.equal(f.journal.read(original, original.attempts[0]!)!.disposed, true)
      } finally { await f.close() }
    })
  }
}

test('HarnessRunner cancel 不接受归属已变的旧 attempt 快照', async () => {
  const f = await fixture()
  try {
    const task = f.authorize()
    const current = f.store.save({ ...task, attempts: [{ ...task.attempts[0]!, state: 'settled' }] }, 'attempt-changed')
    await f.command('allow')
    const result = await f.runner.cancel(current, task.attempts[0]!, AbortSignal.timeout(50))
    assert.equal(result.termination, 'unknown')
    assert.match(result.detail, /授权|归属/)
    const state = await f.command('late')
    assert.deepEqual(state.states?.map(s => s.calls), [1, 1], '旧快照不得调用 owner dispose')
  } finally { await f.close() }
})

test('HarnessRunner 跨进程 dispose 失败即使 completed 晚到仍 unknown，兄弟无副作用', async () => {
  const f = await fixture()
  try {
    await f.command('late')
    const task = f.authorize()
    const result = await f.runner.cancel(task, task.attempts[0]!, AbortSignal.timeout(2000))
    assert.equal(result.termination, 'unknown')
    assert.equal(result.result?.output, 'late-exact')
    assert.equal(result.result?.stopReason, 'completed')
    assert.equal(f.entry().disposed, undefined)
    const state = await f.command('late', 'sibling')
    assert.equal(state.starts, 2)
    assert.deepEqual(state.states?.map(s => s.calls), [2, 1])
    assert.deepEqual(state.states?.map(s => s.released), [false, false])
  } finally { await f.close() }
})
