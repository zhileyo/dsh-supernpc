import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { Context } from '@deepseek-ai/cordis'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HarnessRunner } from '../src/host.ts'
import { ExecutionTimeoutError } from '../src/execution-timeout.ts'
import { Store } from '../src/store.ts'
import { Pipeline } from '../src/pipeline.ts'
import { fixtureAgent } from './fixture-permissions.ts'

test('真实Runner流拦截刷新空闲窗口，其他child的流不刷新本单', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'npc-stream-timeout-'))
  const store = new Store(dir)
  let stream!: (options: any, next: () => AsyncIterable<any>) => AsyncIterable<any>
  let finish!: (value: any) => void
  let accepted!: () => void
  const ready = new Promise<void>(resolve => { accepted = resolve })
  const root = fixtureAgent('root', dir)
  const source = fixtureAgent('source', dir, { provider: 'p', model: 'm' })
  const ctx = {
    on(name: string, callback: typeof stream) { if (name === 'llm/stream') stream = callback },
    llm: { listProviders: () => [{ id: 'p' }] },
    sessionController: { resolveAgent: async () => ({ agent: source }) },
    agents: { create: async () => ({ agent: root, dispose: async () => {} }) },
    subagents: {
      getProvider: () => ({ capabilities: { agentPreset: true, outputSchema: true }, inheritsParentContext: false }),
      startActivation: async () => ({ childId: 'child', messageId: 'message',
        result: new Promise(resolve => { finish = resolve }), dispose: async () => {} }),
    },
  } as unknown as Context
  const runner = new HarnessRunner(ctx, store)
  let now = 0
  try {
    const task = store.intake({ source: 'timeout', sessionId: 'source', text: '解释天气' })
    const running = runner.run({ taskId: task.id, attemptId: 'child', role: 'answer', prompt: '回答', scope: [],
      timeoutMs: 1000, idleTimeoutMs: 120, signal: new AbortController().signal,
      onStep() {}, onOutput() {}, onAccepted() {
        t.mock.timers.enable({ apis: ['setTimeout'] })
        t.mock.method(performance, 'now', () => now)
        accepted()
      } })
    const rejected = assert.rejects(running, error => error instanceof ExecutionTimeoutError
      && error.kind === 'idle' && /已终止，可续办/.test(error.message))
    await ready
    const pulse = async (sessionId: string) => {
      for await (const _chunk of stream({ sessionId, provider: 'p', model: 'm', maxTokens: 8000 }, async function* () {
        yield { type: 'text-delta', index: 0, text: '持续生成' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })) { /* 消费实际流拦截器 */ }
    }
    for (let i = 0; i < 4; i++) {
      now += 100
      t.mock.timers.tick(100)
      await pulse('child')
    }
    assert.equal(now, 400)
    await pulse('other-child')
    now += 120
    t.mock.timers.tick(120)
    await rejected
    finish({ output: [], stopReason: 'error' })
  } finally { t.mock.restoreAll(); await runner.dispose(); store.close(); rmSync(dir, { recursive: true }) }
})

for (const confirmed of [true, false]) {
  test(`流水线超时停办：${confirmed ? '已确认终止允许续办' : '释放未知仅允许对账'}`, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'npc-timeout-stop-'))
    const store = new Store(dir)
    try {
      const task = store.intake({ source: 'timeout', sessionId: 'source', text: '回答问题' })
      const pipeline = new Pipeline(store, {
        async run(input) {
          input.onAccepted({ childId: input.attemptId, messageId: 'message' })
          if (confirmed) {
            input.onTerminated?.()
            const error = new ExecutionTimeoutError('total')
            error.message += '，本次执行已终止，可续办'
            throw error
          }
          throw Object.assign(new Error('子会话终止未确认，须人工核对后续办'), { unsettled: true })
        },
      }, { allowedChecks: [] })
      await pipeline.run(task.id)
      const stopped = store.get(task.id)
      assert.equal(stopped.stop?.code, confirmed ? 'execution-interrupted' : 'execution-unknown')
      assert.equal(stopped.stop?.actions.includes('resume'), confirmed)
      assert.equal(Boolean(stopped.activeAttempt), !confirmed)
    } finally { store.close(); rmSync(dir, { recursive: true }) }
  })
}
