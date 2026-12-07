import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../src/store.ts'
import { buildMetrics, type MetricTask } from '../src/metrics.ts'
import type { Event } from '../src/store.ts'
import { fixtureContract } from './fixture-contract.ts'

function fixture(run: (store: Store) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'npc-metrics-'))
  const store = new Store(dir)
  try { run(store) } finally { store.close(); rmSync(dir, { recursive: true, force: true }) }
}

function event(task: MetricTask, kind: string, id = kind): Event {
  return { id, taskId: task.id, at: task.createdAt, kind, revision: 1, detail: '' }
}

function delivered(task: MetricTask): MetricTask {
  return { ...task, executionKind: 'harness', status: 'delivered',
    plan: fixtureContract(task.text, { kind: 'answer', factors: {}, scope: [], checks: [],
      criteria: [{ id: 'C1', text: '完整回答' }], observations: [{ id: 'O1', text: '核对正文' }] }),
    criteriaVersion: 1,
    artifacts: [{ id: 'v1', hash: 'a'.repeat(64), attemptId: 'work', files: [], diff: '', answer: '真实正文' }],
    attempts: [{ id: 'work', role: 'answer', round: 1, input: '原旨', output: '真实正文',
      startAt: task.createdAt, childId: 'child', messageId: 'message', state: 'settled', stopReason: 'completed' },
    { id: 'review', role: 'review', round: 1, input: '独立核对', output: '核对正文',
      startAt: task.createdAt, childId: 'review-child', messageId: 'review-message', state: 'settled', stopReason: 'completed' }],
    reviews: [{ role: 'review', attemptId: 'review', version: 'v1', verdict: 'pass', body: '独立核验',
      criteriaVersion: 1, intent: 'answer', coversOriginal: true, reasons: [],
      items: [{ id: 'C1', passed: true, evidence: ['artifact:v1', 'observation:O1'] }] }],
    observations: [{ id: 'O1', version: 'v1', attemptId: 'review', passed: true, output: '核对真实正文' }],
    delivery: { version: 'v1', report: '交旨', at: task.createdAt },
  }
}

test('真实台账按受理批次统计，超过摘要分页不截断，归档不改变统计', () => {
  fixture(store => {
    const tasks = Array.from({ length: 125 }, (_, i) => ({
      ...store.intake({ source: `command:s1:${i}`, sessionId: 's1', text: `旨意${i}` }),
      executionKind: 'harness' as const,
    }))
    const samples = tasks.map(t => ({ task: delivered(t), events: store.events(t.id) }))
    samples[0]!.task.archived = true
    const result = buildMetrics(samples, { sessionId: 's1' })
    assert.equal(result.counts.received, 125)
    assert.equal(result.counts.delivered, 125)
    assert.deepEqual(result.rates.automaticDelivery, { numerator: 125, denominator: 125, value: 1 })
  })
})

test('模拟、未核验及缺最终证据的绿色任务不计真实成功，保留独立分类', () => {
  fixture(store => {
    const seed = (id: string) => store.intake({ source: `command:s1:${id}`, sessionId: 's1', text: id })
    const real = delivered(seed('real'))
    const simulation = { ...delivered(seed('simulation')), executionKind: 'simulation' as const }
    const unknown = seed('unknown')
    const falseSuccess = { ...delivered(seed('false')), delivery: undefined }
    const result = buildMetrics([real, simulation, unknown, falseSuccess].map(task => ({ task, events: [] })), { sessionId: 's1' })
    assert.equal(result.counts.received, 4)
    assert.equal(result.counts.delivered, 1)
    assert.equal(result.counts.simulation, 1)
    assert.equal(result.counts.unverified, 2)
    assert.equal(result.rates.automaticDelivery.denominator, 1)
  })
})

test('窗口为受理时间半开区间，会话过滤先于统计；空分母返回无样本', () => {
  fixture(store => {
    const task = delivered(store.intake({ source: 'command:s1:a', sessionId: 's1', text: '甲' }))
    task.createdAt = '2026-11-01T00:00:00.000Z'
    const foreign = { ...task, id: 'foreign', sessionId: 's2' }
    const samples = [task, foreign].map(task => ({ task, events: [] }))
    assert.equal(buildMetrics(samples, { sessionId: 's1', from: task.createdAt, to: '2026-11-02T00:00:00.000Z' }).counts.received, 1)
    const empty = buildMetrics(samples, { sessionId: 's1', to: task.createdAt })
    assert.equal(empty.counts.received, 0)
    assert.equal(empty.rates.automaticDelivery.value, null)
    assert.throws(() => buildMetrics(samples, { sessionId: '' }), /会话/)
    assert.throws(() => buildMetrics(samples, { sessionId: 's1', from: 'invalid' }), /时间/)
    assert.throws(() => buildMetrics(samples, { sessionId: 's1', from: '2026-11-02T00:00:00Z', to: task.createdAt }), /窗口/)
  })
})

test('统计历史质量封驳与治理干预，重置计数器及普通归档不洗历史', () => {
  fixture(store => {
    const task = delivered(store.intake({ source: 'mention:s1:a', sessionId: 's1', text: '甲' }))
    task.status = 'stopped'
    task.attempts[0]!.role = 'work'
    task.rejections = 0
    const events = ['rejected', 'stop-requested', 'resumed', 'grade-changed', 'plan-revised', 'archive', 'delivery-observed']
      .map(kind => event(task, kind))
    events.push(events[1]!)
    events.push({ ...event(task, 'cancel-requested'), taskId: 'foreign' })
    const result = buildMetrics([{ task, events }], { sessionId: 's1' })
    assert.deepEqual(result.rates.qualityRejection, { numerator: 1, denominator: 1, value: 1 })
    assert.equal(result.counts.interventions, 4)
    assert.equal(result.rates.automaticDelivery.numerator, 0)
    assert.equal(result.rates.interventionsPerTask.value, 4)
  })
})

test('缺独立审方或验收观察不能计为真实成功，自动接续不算人工干预', () => {
  fixture(store => {
    const make = (id: string) => delivered(store.intake({ source: `command:s1:${id}`, sessionId: 's1', text: id }))
    const noReview = { ...make('no-review'), reviews: [] }
    const noObservation = { ...make('no-observation'), observations: [] }
    const recovered = make('recovered')
    const result = buildMetrics([{ task: noReview, events: [] }, { task: noObservation, events: [] },
      { task: recovered, events: [event(recovered, 'auto-resumed')] }], { sessionId: 's1' })
    assert.equal(result.counts.unverified, 2)
    assert.equal(result.counts.delivered, 1)
    assert.equal(result.counts.interventions, 0)
    assert.equal(result.rates.automaticDelivery.value, 1)
  })
})

test('进行中和可恢复停办单列，撤旨纳入结案分母；重复任务不双计', () => {
  fixture(store => {
    const make = (id: string, status: MetricTask['status']): MetricTask => ({
      ...store.intake({ source: `command:s1:${id}`, sessionId: 's1', text: id }), executionKind: 'harness', status,
    })
    const canceled = make('canceled', 'cancelled')
    const tasks = [make('running', 'running'), make('stopped', 'stopped'), canceled, canceled]
    const result = buildMetrics(tasks.map(task => ({ task, events: [] })), { sessionId: 's1' })
    assert.equal(result.counts.received, 3)
    assert.equal(result.counts.running, 1)
    assert.equal(result.counts.stopped, 1)
    assert.equal(result.counts.canceled, 1)
    assert.equal(result.rates.automaticDelivery.denominator, 1)
    assert.equal(result.terminalFailureSupported, false)
  })
})

test('非对话任务不进入对话自动交付率分母', () => {
  fixture(store => {
    const make = (source: string) => delivered(store.intake({ source, sessionId: 's1', text: source }))
    const tasks = [make('command:s1:dialogue'), make('board:s1:manual')]
    const result = buildMetrics(tasks.map(task => ({ task, events: [] })), { sessionId: 's1' })
    assert.deepEqual(result.rates.automaticDelivery, { numerator: 1, denominator: 1, value: 1 })
    assert.equal(result.counts.delivered, 2)
  })
})
