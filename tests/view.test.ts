import { test } from 'node:test'
import assert from 'node:assert/strict'
import { projectTask } from '../src/view.ts'
import type { Task } from '../src/domain.ts'
import { buildAttemptSnapshot, bindNegativeEvidence } from '../src/governance.ts'
import { fixtureContract } from './fixture-contract.ts'

function fixture(): Task {
  return {
    id: 'task-1', revision: 1, source: 'command:s:1', sessionId: 's', text: '原始旨意 · 模拟',
    createdAt: '2026-11-15T01:00:00Z', status: 'running', archived: false, round: 2,
    calls: 5, steps: 8, rejections: 1, grade: 'S1',
    proposals: [], negative: [], criteriaVersion: 1,
    plan: fixtureContract('原始旨意 · 模拟', { kind: 'change', factors: {}, scope: ['a.txt'],
      checks: [{ id: 'C1', command: 'node', args: ['check.mjs'] }], criteria: [{ id: 'A1', text: '保留正文' }] }),
    attempts: [
      { id: 'w1', role: 'work', round: 1, input: '旧诏令', output: '旧回奏', startAt: '2026-11-15T01:01:00Z', endAt: '2026-11-15T01:02:00Z' },
      { id: 'r1', role: 'review', round: 1, input: '旧评审', output: '驳回', startAt: '2026-11-15T01:03:00Z', endAt: '2026-11-15T01:04:00Z' },
      { id: 'w2', role: 'work', round: 2, input: '新诏令', output: '新回奏', startAt: '2026-11-15T01:05:00Z', endAt: '2026-11-15T01:06:00Z' },
      { id: 'r2', role: 'review', round: 2, input: '新评审', startAt: '2026-11-15T01:07:00Z' },
    ],
    artifacts: [
      { id: 'v1', hash: 'h1', attemptId: 'w1', files: [{ path: 'a.txt', content: '旧正文' }], diff: '-旧' },
      { id: 'v2', hash: 'h2', attemptId: 'w2', files: [{ path: 'a.txt', content: '新正文' }], diff: '+新' },
    ],
    checks: [{ id: 'C1', command: 'node', args: ['check.mjs'], version: 'v2', output: '通过', exitCode: 0, at: '2026-11-15T01:06:00Z' }],
    reviews: [{ role: 'review', attemptId: 'r1', version: 'v1', criteriaVersion: 1, intent: 'change', coversOriginal: false,
      verdict: 'reject', body: '驳回原文', items: [{ id: 'A1', passed: false, evidence: ['artifact:v1', 'check:C1'] }], reasons: ['缺正文'] }],
  }
}

test('封驳裁定仅开放当前修复段三驳且已结停办，不以累计历史猜测', () => {
  const task = { ...fixture(), status: 'stopped' as const, rejections: 6, rejectionBase: 3,
    stop: { category: 'quality' as const, reason: '三次封驳', conditions: [], actions: [],
      at: '2026-11-25T00:00:00Z', lastActivity: '封驳', artifacts: [], remaining: { calls: 1, steps: 1 } } }
  assert.equal(projectTask(task, []).rejectionDecisionAvailable, true)
  for (const patch of [{ rejectionBase: 6 }, { status: 'running' as const }, { activeAttempt: 'w2' },
    { rootState: 'unknown' as const }, { compensationBlock: {
      attemptId: 'w2', writesHash: 'hash', error: '待核', at: '2026-11-25T00:00:00Z',
    } }, { plan: undefined }]) {
    assert.equal(projectTask({ ...task, ...patch } as Task, []).rejectionDecisionAvailable, false)
  }
})

test('裁变证据投影只选当前方案与验收版本，原始历史保持完整', () => {
  const raw = fixture()
  const negative = () => bindNegativeEvidence(raw, { attemptId: 'w2', version: 'v2', code: 'wrong',
    criteria: ['A1'], approach: '旧算法', reason: '缺正文', rootCause: '遗漏边界',
    alternative: '新算法', evidence: ['artifact:v2'] })
  const old = negative()
  raw.plan = { ...raw.plan!, scope: ['a.txt', 'b.txt'] }
  const current = negative()
  raw.negative = [old, current]
  const projected = projectTask(raw, [])
  assert.deepEqual(projected.revisionNegatives, [current])
  assert.deepEqual(projected.raw.task.negative, [old, current])
})

test('奏卷区分轮次，保留原文和历史封驳，不以旧核验放行新版本', () => {
  const task = projectTask(fixture(), [])
  assert.equal(task.requirement, '原始旨意 · 模拟')
  assert.equal(task.createdAt, '2026-11-15T01:00:00Z')
  assert.equal(task.updatedAt, task.at)
  assert.equal(task.rounds.length, 2)
  assert.equal(task.rounds[0].nodes.find((n: any) => n.kind === '初审').state, 'rejected')
  assert.equal(task.rounds[1].nodes.find((n: any) => n.kind === '施工').artifacts[0].content, '新正文')
  assert.equal(task.acceptance[0].state, 'todo')
  assert.equal(task.acceptance[0].evidenceHistory[0].version, 'v1')
})

test('受阻办差保留输出和实际命令结果，不伪造完成', () => {
  const raw = fixture()
  raw.status = 'stopped'
  raw.stopReason = '执行终止待确认'
  raw.attempts[3].error = '断连'
  raw.attempts[3].output = '未完成的原文'
  const task = projectTask(raw, [])
  const node = task.rounds.at(-1).nodes.find((n: any) => n.kind === '初审')
  assert.equal(node.state, 'blocked')
  assert.equal(node.output, '未完成的原文')
  assert.equal(node.version, 'v2')
  assert.match(node.verification.output, /退出码 0/)
  assert.equal(task.stop.kind, 'restart')
  assert.equal(task.acceptance[0].state, 'todo')
})

test('当前条陈变更不能覆盖派发时上下文，后来的封驳覆盖同版旧通过', () => {
  const raw = fixture()
  raw.attempts[2].context = { scope: ['a.txt'], criteria: [{ ...raw.plan!.criteria[0]!, text: '派发时标准' }], dependencies: [], rejections: [] }
  raw.attempts[2].snapshot = buildAttemptSnapshot({ ...raw, plan: { ...raw.plan!,
    criteria: raw.attempts[2].context.criteria }, artifacts: [raw.artifacts[0]] })
  raw.plan!.criteria[0].text = '当前标准'
  raw.attempts[3].endAt = '2026-11-15T01:08:00Z'
  raw.reviews.push(
    { role: 'review', attemptId: 'r2', version: 'v2', verdict: 'pass', body: '曾通过', items: [{ id: 'A1', passed: true, evidence: ['artifact:v2', 'check:C1'] }], reasons: [] },
    { role: 'review', attemptId: 'r2', version: 'v2', verdict: 'reject', body: '后封驳', items: [{ id: 'A1', passed: false, evidence: ['artifact:v2', 'check:C1'] }], reasons: ['未满足'] },
  )
  const task = projectTask(raw, [])
  const work = task.rounds[1].nodes.find((n: any) => n.kind === '施工')
  assert.equal(work.input.acceptance[0].text, '派发时标准')
  assert.equal(task.acceptance[0].state, 'fail')
  assert.equal(task.acceptance[0].text, '当前标准')
})

test('直答包含立项、承办与独立核验，承办角色为中书令', () => {
  const raw = fixture()
  raw.grade = undefined
  raw.plan = fixtureContract(raw.text, { kind: 'answer', factors: {}, scope: [], checks: [],
    criteria: [{ id: 'A1', text: '回答完整' }], observations: [{ id: 'O1', text: '独立核对回答覆盖全部原旨' }] })
  raw.attempts = [
    { id: 'p1', role: 'plan', round: 1, input: '立项诏令', output: '计划', startAt: '2026-11-15T01:00:00Z', endAt: '2026-11-15T01:01:00Z' },
    { id: 'a1', role: 'answer', round: 1, input: '回答原始旨意', output: '真实回答', startAt: '2026-11-15T01:02:00Z', endAt: '2026-11-15T01:03:00Z' },
    { id: 'r3', role: 'review', round: 1, input: '独立核验回答', output: '完整覆盖原旨',
      childId: 'answer-reviewer', state: 'settled', stopReason: 'completed',
      startAt: '2026-11-15T01:03:00Z', endAt: '2026-11-15T01:04:00Z',
      structured: { observations: [{ id: 'O1', passed: true, output: '回答覆盖全部原旨' }] } },
  ]
  raw.artifacts = [{ id: 'v3', hash: 'h3', attemptId: 'a1', files: [], diff: '', answer: '真实回答' }]
  raw.checks = []
  raw.reviews = [{ role: 'review', attemptId: 'r3', version: 'v3', criteriaVersion: 1, intent: 'answer', coversOriginal: true,
    verdict: 'pass', body: '完整覆盖原旨', items: [{ id: 'A1', passed: true, evidence: ['artifact:v3', 'observation:O1'] }], reasons: [] }]
  raw.round = 1
  raw.attempts[1]!.snapshot = buildAttemptSnapshot({ ...raw, artifacts: [], reviews: [] })
  raw.attempts[2]!.snapshot = buildAttemptSnapshot({ ...raw, reviews: [] })
  raw.delivery = { version: 'v3', report: '交旨回奏', at: '2026-11-15T01:04:00Z' }
  raw.status = 'delivered'
  const task = projectTask(raw, [])
  assert.deepEqual(task.rounds[0].nodes.map((n: any) => `${n.kind}/${n.role}`), ['立项/中书令', '承办/中书令', '初审/刑部尚书'])
  assert.equal(task.tier, '直答')
  assert.equal(task.deliveryVersion, 'v3')
  assert.equal(task.rounds[0].nodes[1].artifacts[0].content, '真实回答')
  assert.ok(task.acceptance.every((a: any) => a.state === 'pass'))
})

test('升为 M 不给旧 S1 轮补写门下节点，历史输入保留预算和品级', () => {
  const raw = fixture()
  raw.grade = 'M'
  raw.attempts[0]!.snapshot = buildAttemptSnapshot({ ...raw, grade: 'S1', round: 1, artifacts: [], reviews: [],
    plan: { ...raw.plan!, budget: 1, criteria: [{ ...raw.plan!.criteria[0]!, text: '旧标准' }] } })
  const task = projectTask(raw, [])
  assert.equal(task.rounds[0].nodes.some((n: any) => n.kind === '复审'), false)
  const input = task.rounds[0].nodes.find((n: any) => n.kind === '施工').input
  assert.equal(input.grade, 'S1')
  assert.equal(input.budget, 1)
  assert.deepEqual(input.required, ['review'])
})

test('停因优先结构化类别，投影保留在途和补偿护栏', () => {
  const raw = fixture()
  raw.status = 'stopped'
  raw.stopReason = '预算不足'
  raw.stop = { category: 'unknown', reason: '精确执行待核', at: raw.createdAt,
    lastActivity: raw.createdAt, artifacts: [], remaining: { calls: 1, steps: 1 },
    conditions: ['先对账'], actions: ['reconcile', 'export'] }
  raw.activeAttempt = 'r2'
  const task = projectTask(raw, [])
  assert.equal(task.stop.category, 'unknown')
  assert.equal(task.stop.kind, 'restart')
  assert.equal(task.stop.reason, '精确执行待核')
  assert.match(task.resumeBlocked, /对账/)
})

test('验收修订使旧封驳和旧通过失效，当前独立评审才能投影通过', () => {
  const raw = fixture()
  raw.criteriaVersion = 2
  raw.reviews.push({ role: 'review', attemptId: 'r2', version: 'v2', criteriaVersion: 1,
    verdict: 'reject', body: '旧标准封驳', items: [{ id: 'A1', passed: false, evidence: ['artifact:v2'] }], reasons: [] })
  assert.equal(projectTask(raw, []).acceptance[0].state, 'todo')
  raw.reviews.push({ role: 'review', attemptId: 'r2', version: 'v2', criteriaVersion: 2,
    verdict: 'pass', body: '本版通过', items: [{ id: 'A1', passed: true, evidence: ['artifact:v2'] }], reasons: [] })
  assert.equal(projectTask(raw, []).acceptance[0].state, 'pass')
})

test('派发输入验收按当时依赖评审投影，不全写待核也不吸收未来意见', () => {
  const raw = fixture()
  raw.attempts[2].context = { scope: ['a.txt'], criteria: [{ ...raw.plan!.criteria[0]!, text: '保留正文' }],
    dependencies: [{ id: 'w1', role: 'work', round: 1, output: '旧回奏', artifacts: [raw.artifacts[0]] }],
    rejections: [raw.reviews[0]] }
  const input = projectTask(raw, []).rounds[1].nodes.find((n: any) => n.kind === '施工').input
  assert.equal(input.acceptance[0].state, 'fail')
})

test('新增补偿事件使用中文投影并可供旧审计页复用', () => {
  const raw = fixture()
  const task = projectTask(raw, [{ id: 'e1', taskId: raw.id, at: raw.createdAt,
    revision: 1, kind: 'compensation-unknown', detail: '待核' }])
  assert.equal(task.audit[0].action, '补偿结果待核')
  assert.equal(task.auditEventNames['compensation-blocked'], '补偿受阻')
})

test('续办后残留历史停办记录不投影成当前停办', () => {
  const raw = fixture()
  raw.stop = { category: 'capability', reason: '旧停因', at: raw.createdAt,
    lastActivity: raw.createdAt, artifacts: [], remaining: { calls: 1, steps: 1 },
    conditions: ['补齐能力'], actions: ['resume'] }
  assert.equal(projectTask(raw, []).stop, null)
})

test('完整派发快照中的真实验收状态与原旨直接投影，不反填当前台账', () => {
  const raw = fixture()
  const snapshot = buildAttemptSnapshot(raw)
  snapshot.original = '派发时原旨'
  snapshot.acceptance[0].status = 'pass'
  snapshot.acceptance[0].evidence = ['artifact:v1']
  raw.attempts[2].snapshot = snapshot
  const input = projectTask(raw, []).rounds[1].nodes.find((n: any) => n.kind === '施工').input
  assert.equal(input.requirement, '派发时原旨')
  assert.equal(input.acceptance[0].state, 'pass')
  assert.deepEqual(input.acceptance[0].evidence, ['artifact:v1'])
  assert.deepEqual(input.usage, snapshot.usage)
})
