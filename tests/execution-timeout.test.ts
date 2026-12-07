import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ExecutionTimeoutError, waitForExecution } from '../src/execution-timeout.ts'

for (const scenario of ['complete', 'idle', 'total', 'cancel'] as const) {
  test(`执行等待：${scenario} 保留活动、总时限与取消边界`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    let now = 0
    t.mock.method(performance, 'now', () => now)
    let touch!: () => void
    let finish!: (value: string) => void
    let removed = false
    const controller = new AbortController()
    const waiting = waitForExecution(new Promise<string>(resolve => { finish = resolve }), {
      timeoutMs: 500, idleTimeoutMs: 120, signal: controller.signal,
      watch(callback) { touch = callback; return () => { removed = true } },
    })
    const expected = scenario === 'complete' ? waiting : assert.rejects(waiting, error => {
      if (scenario === 'cancel') return error === controller.signal.reason
      return error instanceof ExecutionTimeoutError && error.kind === scenario && error.code === 'execution-interrupted'
    })
    const advance = (ms: number) => { now += ms; t.mock.timers.tick(ms) }
    if (scenario === 'idle') {
      advance(100)
      touch()
      advance(119)
      assert.equal(removed, false)
      advance(1)
    } else if (scenario === 'cancel') {
      touch()
      controller.abort(new Error('来源取消'))
    } else {
      for (let i = 0; i < 4; i++) { advance(100); touch() }
      if (scenario === 'complete') finish('成果')
      else { touch(); advance(100) }
    }
    assert.equal(await expected, scenario === 'complete' ? '成果' : undefined)
    assert.equal(removed, true)
  })
}
