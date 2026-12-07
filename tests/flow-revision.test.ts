import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Store } from '../src/store.ts'
import { Pipeline } from '../src/pipeline.ts'
import { bindNegativeEvidence, makeRevisionDecision, planFingerprint } from '../src/governance.ts'
import type { NegativeEvidence, RevisionDecision, RevisionEvidence } from '../src/governance.ts'
import { parsePlan } from '../src/domain.ts'
import type { Plan, Task } from '../src/domain.ts'

const original = '修复边界算法'
const check = { id: 'c', command: process.execPath, args: ['-e', 'process.exit(0)'] }
const initial = parsePlan({
  kind: 'change', factors: { files: 1, domains: 1, risk: 'none', parallel: false },
  scope: ['a.txt'], checks: [check], observations: [],
  criteria: [{ id: 'a', text: '保留边界', requirementIds: ['r'], checkIds: ['c'], observationIds: [] }],
  acceptance: { original, criteriaVersion: 1, requirements: [{ id: 'r', text: original, start: 0, end: original.length }] },
  proposal: { changes: '选择边界算法：filter(x => x > 0)', verification: '核对正文', done: '保留边界' },
}, { original })

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'onenpc-flow-revision-'))
  const store = new Store(join(directory, 'ledger'))
  let task = store.intake({ source: 'flow-revision', sessionId: 's', text: original, plan: initial })
  task = store.save({ ...task, status: 'stopped', grade: 'S1', phase: 'work',
    calls: 7, steps: 19, rejections: 3, rejectionBase: 0, round: 1 }, 'fixture-stopped')
  let runs = 0
  // 无cwd的受理前能力停办，不创建施工副本或派发模型；revise及存档均走正式入口。
  const pipeline = new Pipeline(store, { async run() {
    runs++
    throw new Error('裁变测试不得派发模型')
  } }, { allowedChecks: [check] })
  const negative = (code = 'boundary', rootCause = '排除了零边界') => {
    const t = store.get(task.id)
    const attemptId = `w-${t.round}-${t.attempts.length}`, version = `v-${t.round}-${t.artifacts.length}`
    const next: Task = { ...t,
      attempts: [...t.attempts, { id: attemptId, role: 'work', round: t.round, startAt: 'now', input: '', resultVersion: version }],
      artifacts: [...t.artifacts, { id: version, attemptId, hash: `hash-${version}`, files: [], diff: '' }] }
    const n = bindNegativeEvidence(next, { attemptId, version, code, criteria: ['a'],
      approach: next.plan!.proposal!.changes, reason: '边界错误', rootCause,
      alternative: '保留零边界', evidence: [`artifact:${version}`] })
    task = store.save({ ...next, negative: [...next.negative, n] }, 'fixture-negative')
    return n
  }
  return { store, pipeline, id: task.id, negative, runs: () => runs,
    close() { store.close(); rmSync(directory, { recursive: true, force: true }) } }
}

function resolution(n: NegativeEvidence): RevisionEvidence {
  return { fingerprint: n.fingerprint, bodyHash: n.bodyHash, resolution: '增加授权范围以修复边界缺陷' }
}

function algorithmEvidence(n: NegativeEvidence, previous: Plan, next: Plan,
  before = 'filter(x => x > 0)', after = 'filter(x => x >= 0)') {
  return { ...resolution(n), resolution: `针对${n.rootCause}，将${before}替换为${after}，保留零边界`,
    proposalChange: { previousPlanHash: planFingerprint(previous), nextPlanHash: planFingerprint(next),
      rootCause: n.rootCause, previous: before, next: after } }
}

test('正式Pipeline.revise连续两次有据裁变只消费当前负证据，完整保留预算和历史', async () => {
  const f = fixture()
  try {
    const first = f.negative()
    const secondPlan = { ...initial, scope: ['a.txt', 'b.txt'] }
    await f.pipeline.revise(f.id, secondPlan, '首次裁变', [resolution(first)])
    const afterFirst = f.store.get(f.id)
    assert.equal(afterFirst.planChanges?.length, 1)
    assert.equal(afterFirst.status, 'stopped')
    const second = f.negative('second-boundary', '遗漏另一个边界')
    const beforeSecond = f.store.get(f.id)
    const thirdPlan = { ...secondPlan, scope: ['a.txt', 'b.txt', 'c.txt'] }
    await f.pipeline.revise(f.id, thirdPlan, '第二次裁变', [resolution(second)])
    const result = f.store.get(f.id)
    assert.deepEqual(result.negative, [first, second])
    assert.deepEqual(result.attempts, beforeSecond.attempts)
    assert.deepEqual(result.artifacts, beforeSecond.artifacts)
    assert.deepEqual(result.reviews, beforeSecond.reviews)
    assert.equal(result.planChanges?.length, 2)
    assert.deepEqual((result.planChanges![1] as RevisionDecision).evidence, [resolution(second)])
    assert.equal(result.calls, 7)
    assert.equal(result.steps, 19)
    assert.equal(result.rejections, 3)
    assert.equal(result.rejectionBase, 3)
    assert.equal(result.round, 3)
    assert.equal(f.runs(), 0)
  } finally { f.close() }
})

test('正式Pipeline.revise同范围同检查的算法变更须逐缺陷绑定新旧方案', async () => {
  const f = fixture()
  try {
    const n = f.negative()
    const next = { ...initial, proposal: { ...initial.proposal!, changes: '选择边界算法：filter(x => x >= 0)' } }
    await f.pipeline.revise(f.id, next, '换用包含零的边界算法', [algorithmEvidence(n, initial, next)])
    const result = f.store.get(f.id)
    assert.deepEqual(result.plan?.scope, initial.scope)
    assert.deepEqual(result.plan?.checks, initial.checks)
    assert.equal(result.plan?.proposal?.changes, next.proposal.changes)
    assert.equal((result.planChanges![0] as RevisionDecision).previousPlanHash, planFingerprint(initial))
    assert.equal((result.planChanges![0] as RevisionDecision).nextPlanHash, planFingerprint(next))
    assert.deepEqual(result.negative, [n])
    assert.equal(f.runs(), 0)
  } finally { f.close() }
})

test('正式算法裁变允许省略方案摘要，裁决逐缺陷绑定实际摘要且保留解决原文', async () => {
  const f = fixture()
  try {
    const n1 = f.negative(), n2 = f.negative('negative-boundary', '遗漏另一边界')
    const next = { ...initial, proposal: { ...initial.proposal!, changes: '选择边界算法：filter(x => x >= 0)' } }
    const evidence = [n1, n2].map(n => {
      const bound = algorithmEvidence(n, initial, next)
      return { ...bound, proposalChange: {
        previous: bound.proposalChange.previous, next: bound.proposalChange.next, rootCause: n.rootCause,
      } }
    })
    const savedEvidence = structuredClone(evidence)
    await f.pipeline.revise(f.id, next, '不用手算摘要的算法裁变', evidence)
    const result = f.store.get(f.id)
    const decision = result.planChanges![0] as RevisionDecision
    assert.deepEqual(decision.evidence, evidence.map(e => ({ ...e, proposalChange: { ...e.proposalChange,
      previousPlanHash: planFingerprint(initial), nextPlanHash: planFingerprint(result.plan!),
    } })))
    assert.equal(decision.previousPlanHash, planFingerprint(initial))
    assert.equal(decision.nextPlanHash, planFingerprint(result.plan!))
    assert.deepEqual(evidence, savedEvidence)
    assert.deepEqual(result.negative, [n1, n2])
    console.log(`裁决实际摘要 previous=${decision.previousPlanHash} next=${decision.nextPlanHash}`)
  } finally { f.close() }
})

test('正式裁变拒绝遗漏当前负证据、重复依据、历史依据及伪造摘要，拒绝时不写台账', async () => {
  const f = fixture()
  try {
    const n1 = f.negative()
    const n2 = f.negative('other', '遗漏负边界')
    const next = { ...initial, scope: ['a.txt', 'b.txt'] }
    const before = f.store.get(f.id)
    for (const evidence of [
      [resolution(n1)], [resolution(n1), resolution(n1), resolution(n2)],
      [resolution(n1), { ...resolution(n2), bodyHash: 'forged' }],
    ]) {
      assert.throws(() => f.pipeline.revise(f.id, next, '非法裁变', evidence), /负证据/)
      assert.deepEqual(f.store.get(f.id), before)
    }
    await f.pipeline.revise(f.id, next, '完整裁变', [resolution(n1), resolution(n2)])
    const n3 = f.negative('current', '当前缺陷')
    const current = f.store.get(f.id)
    assert.throws(() => f.pipeline.revise(f.id, { ...next, scope: [...next.scope, 'c.txt'] },
      '不能混用历史', [resolution(n1), resolution(n3)]), /负证据/)
    assert.deepEqual(f.store.get(f.id), current)
  } finally { f.close() }
})

test('正式裁变按当前验收版本选择，校验器不能通过输入子集遗漏当前存档', async () => {
  const f = fixture()
  try {
    const old = f.negative()
    const current = f.store.save({ ...f.store.get(f.id), criteriaVersion: 2 }, 'fixture-criteria-version')
    const n = f.negative('current', '新版边界')
    const task = f.store.get(f.id)
    const input = { actor: 'user' as const, reason: '按新版完整负证据裁变',
      next: { ...initial, scope: ['a.txt', 'b.txt'] }, negative: [old, n], evidence: [resolution(n)] }
    assert.equal(makeRevisionDecision(task, input).evidence.length, 1)
    assert.throws(() => makeRevisionDecision(task, { ...input, negative: [old] }), /负证据/)
    await f.pipeline.revise(f.id, input.next, input.reason, input.evidence)
    assert.deepEqual(f.store.get(f.id).negative, [old, n])
    assert.equal(current.criteriaVersion, 2)
  } finally { f.close() }
})

test('同缺陷指纹的各成果版本均须解决，不能只凭指纹漏掉当前正文', async () => {
  const f = fixture()
  try {
    const n1 = f.negative(), n2 = f.negative()
    assert.equal(n1.fingerprint, n2.fingerprint)
    assert.notEqual(n1.bodyHash, n2.bodyHash)
    const task = f.store.get(f.id)
    const next = { ...initial, scope: ['a.txt', 'b.txt'] }
    assert.throws(() => f.pipeline.revise(f.id, next, '不能漏掉另一成果', [resolution(n1)]), /负证据/)
    assert.throws(() => makeRevisionDecision(task, {
      actor: 'user', reason: '不能传入存档子集', next, negative: [n1], evidence: [resolution(n1)],
    }), /不得遗漏/)
    await f.pipeline.revise(f.id, next, '逐成果解决', [resolution(n1), resolution(n2)])
    assert.deepEqual(f.store.get(f.id).negative, [n1, n2])
  } finally { f.close() }
})

test('正式裁变拒绝纯换措辞、排版、机械reset及未绑定根因的新算法', () => {
  const f = fixture()
  try {
    const n = f.negative()
    const before = f.store.get(f.id)
    const algorithm = { ...initial, proposal: { ...initial.proposal!, changes: '选择边界算法：filter(x => x >= 0)' } }
    const bound = algorithmEvidence(n, initial, algorithm)
    const cases = [
      { next: initial, evidence: [resolution(n)] },
      { next: { ...initial, budget: 2 }, evidence: [resolution(n)] },
      { next: { ...initial, proposal: { ...initial.proposal!, changes: '更好的边界算法：filter(x => x > 0)' } },
        evidence: [resolution(n)] },
      { next: { ...initial, proposal: { ...initial.proposal!, changes: '更好的边界算法：filter(x => x > 0)' } },
        evidence: [algorithmEvidence(n, initial,
          { ...initial, proposal: { ...initial.proposal!, changes: '更好的边界算法：filter(x => x > 0)' } },
          'filter(x => x > 0)', 'filter(x => x > 0)')] },
      { next: { ...initial, proposal: { ...initial.proposal!, verification: '仔细核对正文' } }, evidence: [bound] },
      { next: algorithm, evidence: [resolution(n)] },
      { next: algorithm, evidence: [{ ...bound, proposalChange: { ...bound.proposalChange, previousPlanHash: 'forged' } }] },
      { next: algorithm, evidence: [{ ...bound, proposalChange: { ...bound.proposalChange, nextPlanHash: 'forged' } }] },
      { next: algorithm, evidence: [{ ...bound, resolution: '改算法就能解决',
        proposalChange: { previous: bound.proposalChange.previous, next: bound.proposalChange.next, rootCause: n.rootCause } }] },
      { next: algorithm, evidence: [{ ...bound, proposalChange: { ...bound.proposalChange, rootCause: '无关根因' } }] },
      { next: algorithm, evidence: [{ ...bound, proposalChange: { ...bound.proposalChange, previous: '虚构旧算法' } }] },
      { next: { ...initial, proposal: { ...initial.proposal!, changes: '选择边界算法：filter( x => x > 0 )' } },
        evidence: [algorithmEvidence(n, initial,
          { ...initial, proposal: { ...initial.proposal!, changes: '选择边界算法：filter( x => x > 0 )' } },
          'filter(x => x > 0)', 'filter( x => x > 0 )')] },
    ]
    for (const c of cases) {
      assert.throws(() => f.pipeline.revise(f.id, c.next, '裁变申请', c.evidence), /新方案|实质|方案正文/)
      assert.deepEqual(f.store.get(f.id), before)
    }
  } finally { f.close() }
})
