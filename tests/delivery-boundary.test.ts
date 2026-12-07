import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  DeliveryCoordinator, DeliveryJournal, deliveryActionKey,
  type DeliveryAdapter, type DeliveryOutcome,
} from '../src/delivery.ts'

const artifactHash = 'a'.repeat(64)
const binding = { taskId: 'boundary', artifactHash, kind: 'deploy' as const,
  target: 'local-test-service', authorizationId: 'grant', required: true }
const input = { taskId: binding.taskId, artifactHash, actions: [binding] }
const key = deliveryActionKey(binding)
const receipt = (k = key): DeliveryOutcome => ({ key: k, status: 'succeeded', evidence: '精确查询', externalId: 'version-1' })
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'npc-delivery-boundary-'))
  const journal = new DeliveryJournal(dir)
  return { journal, close() { rmSync(dir, { recursive: true, force: true }) } }
}
async function bounded<T>(promise: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('协调器等待无界')), 250)
    })])
  } finally { clearTimeout(timer) }
}

for (const mode of ['execute', 'reconcile'] as const) {
  test(`挂起 ${mode} 有界返回 unknown，持久 intent 保留，晚到结果不复活`, async () => {
    const f = fixture()
    let finish!: (r: DeliveryOutcome) => void
    let adapterSignal: AbortSignal | undefined
    let adapterTimeout: number | undefined
    let executions = 0, reconciliations = 0
    const adapter: DeliveryAdapter = {
      execute(_c, options) {
        executions++
        adapterSignal = options?.signal
        adapterTimeout = options?.timeoutMs
        return new Promise(resolve => { finish = resolve })
      },
      reconcile(_c, options) {
        reconciliations++
        adapterSignal = options?.signal
        adapterTimeout = options?.timeoutMs
        return new Promise(resolve => { finish = resolve })
      },
    }
    try {
      if (mode === 'reconcile') f.journal.claim({ ...binding, key })
      const coordinator = new DeliveryCoordinator(f.journal, {
        authorizations: [binding], adapters: { deploy: adapter }, timeoutMs: 20,
      })
      const result = await bounded(coordinator.run(input, mode))
      assert.equal(result.status, 'stopped')
      assert.equal(result.actions[0]!.state, 'unknown')
      assert.equal(adapterSignal?.aborted, true)
      assert.equal(adapterTimeout, 20)
      assert.equal(f.journal.read(key)!.state, 'intent')
      finish(receipt())
      await new Promise(resolve => setImmediate(resolve))
      assert.equal(f.journal.read(key)!.state, 'intent')
      assert.equal(executions, mode === 'execute' ? 1 : 0)
      assert.equal(reconciliations, mode === 'execute' ? 0 : 1)
      const recovered = new DeliveryCoordinator(f.journal, {
        authorizations: [binding], adapters: { deploy: { execute: async () => { throw new Error('不得重发') },
          reconcile: async () => receipt() } },
      })
      assert.equal((await recovered.run(input, 'reconcile')).actions[0]!.state, 'succeeded')
    } finally { f.close() }
  })
}

test('取消挂起部署通知 adapter，保留 intent，晚到成功不写日志或启动 health', async () => {
  const f = fixture(), abort = new AbortController()
  let started!: () => void, finish!: (r: DeliveryOutcome) => void
  const ready = new Promise<void>(resolve => { started = resolve })
  let signal: AbortSignal | undefined, healthCalls = 0
  const health = { ...binding, kind: 'health' as const }
  const adapter: DeliveryAdapter = {
    execute(_c, options) { signal = options?.signal; started(); return new Promise(resolve => { finish = resolve }) },
    reconcile: async () => receipt(),
  }
  try {
    const coordinator = new DeliveryCoordinator(f.journal, {
      authorizations: [binding, health], adapters: { deploy: adapter, health: {
        execute: async c => { healthCalls++; return receipt(c.key) }, reconcile: async c => receipt(c.key),
      } },
    })
    const running = coordinator.run({ ...input, actions: [binding, health] }, 'execute', { signal: abort.signal })
    await ready
    abort.abort()
    const result = await bounded(running)
    assert.equal(result.actions[0]!.state, 'unknown')
    assert.equal(result.status, 'stopped')
    assert.equal(signal?.aborted, true)
    finish(receipt())
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(f.journal.read(key)!.state, 'intent')
    assert.equal(healthCalls, 0)
  } finally { f.close() }
})

test('部署已产生效果但响应丢失：后续仅 reconcile 原 key', async () => {
  const f = fixture()
  let effects = 0
  const adapter: DeliveryAdapter = {
    execute() { effects++; return new Promise(() => {}) },
    reconcile: async c => receipt(c.key),
  }
  try {
    const coordinator = new DeliveryCoordinator(f.journal, { authorizations: [binding], adapters: { deploy: adapter }, timeoutMs: 20 })
    assert.equal((await bounded(coordinator.run(input))).status, 'stopped')
    assert.equal((await coordinator.run(input)).status, 'completed')
    assert.equal(effects, 1)
  } finally { f.close() }
})

for (const patch of [
  undefined,
  { target: 'other', artifactHash, deploymentId: 'version-1' },
  { target: binding.target, artifactHash: 'b'.repeat(64), deploymentId: 'version-1' },
  { target: binding.target, artifactHash, deploymentId: 'wrong-version' },
]) {
  test(`HTTP 成功不能代替授权目标、成果及部署版本核对：${JSON.stringify(patch)}`, async () => {
    const f = fixture(), health = { ...binding, kind: 'health' as const }
    try {
      const coordinator = new DeliveryCoordinator(f.journal, {
        authorizations: [binding, health], adapters: {
          deploy: { execute: async () => receipt(), reconcile: async () => receipt() },
          health: { execute: async c => ({ ...receipt(c.key), evidence: 'HTTP 200', health: patch }),
            reconcile: async c => ({ ...receipt(c.key), evidence: 'HTTP 200', health: patch }) },
        },
      })
      const result = await coordinator.run({ ...input, actions: [binding, health] })
      assert.equal(result.actions[1]!.state, 'unknown')
      assert.equal(result.status, 'stopped')
      assert.equal(f.journal.read(deliveryActionKey(health))!.state, 'intent')
    } finally { f.close() }
  })
}

test('错误版本的健康失败不能授权回滚另一个部署', async () => {
  const f = fixture(), health = { ...binding, kind: 'health' as const }, rollback = { ...binding, kind: 'rollback' as const }
  let rollbacks = 0
  try {
    const coordinator = new DeliveryCoordinator(f.journal, {
      authorizations: [binding, health, rollback], adapters: {
        deploy: { execute: async () => receipt(), reconcile: async () => receipt() },
        health: { execute: async c => ({ ...receipt(c.key), status: 'failed',
          health: { target: binding.target, artifactHash, deploymentId: 'another-version' } }),
        reconcile: async c => receipt(c.key) },
        rollback: { execute: async c => { rollbacks++; return receipt(c.key) }, reconcile: async c => receipt(c.key) },
      },
    })
    const result = await coordinator.run({ ...input, actions: [binding, health, rollback] })
    assert.equal(result.actions[1]!.state, 'unknown')
    assert.equal(result.actions[2]!.state, 'skipped')
    assert.equal(rollbacks, 0)
  } finally { f.close() }
})

test('预取消不派发也不创建 intent；挂起开工护栏超时不晚到派发', async () => {
  const f = fixture(), abort = new AbortController()
  let finish!: () => void, calls = 0
  const adapter: DeliveryAdapter = {
    execute: async () => { calls++; return receipt() }, reconcile: async () => receipt(),
  }
  try {
    abort.abort()
    const coordinator = new DeliveryCoordinator(f.journal, { authorizations: [binding], adapters: { deploy: adapter },
      timeoutMs: 20, beforeAction: () => new Promise(resolve => { finish = resolve }) })
    assert.equal((await coordinator.run(input, 'execute', { signal: abort.signal })).status, 'stopped')
    assert.equal(f.journal.read(key), undefined)
    assert.equal((await bounded(coordinator.run(input))).status, 'stopped')
    finish()
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(f.journal.read(key), undefined)
    assert.equal(calls, 0)
  } finally { f.close() }
})

test('健康成功的目标/hash/version 凭据写入并从持久日志读取', async () => {
  const f = fixture(), health = { ...binding, kind: 'health' as const }
  const proof = { target: binding.target, artifactHash, deploymentId: 'version-1' }
  try {
    const coordinator = new DeliveryCoordinator(f.journal, {
      authorizations: [binding, health], adapters: {
        deploy: { execute: async () => receipt(), reconcile: async () => receipt() },
        health: { execute: async c => ({ ...receipt(c.key), health: proof }), reconcile: async c => receipt(c.key) },
      },
    })
    const result = await coordinator.run({ ...input, actions: [binding, health] })
    assert.equal(result.status, 'completed')
    assert.deepEqual(f.journal.read(deliveryActionKey(health))!.outcome!.health, proof)
    const replay = await new DeliveryCoordinator(f.journal).run({ ...input, actions: [binding, health] }, 'reconcile')
    assert.equal(replay.status, 'completed')
    assert.deepEqual(replay.actions[1]!.outcome!.health, proof)
  } finally { f.close() }
})

test('开工护栏无原因 reject 仍阻止动作，不能当作通过', async () => {
  const f = fixture()
  let calls = 0
  try {
    const coordinator = new DeliveryCoordinator(f.journal, { authorizations: [binding],
      beforeAction: () => Promise.reject(), adapters: { deploy: {
        execute: async () => { calls++; return receipt() }, reconcile: async () => receipt(),
      } } })
    const result = await coordinator.run(input)
    assert.equal(calls, 0)
    assert.equal(result.status, 'stopped')
    assert.equal(f.journal.read(key), undefined)
  } finally { f.close() }
})
