import { test } from 'node:test'
import assert from 'node:assert/strict'
import { reviseCriteria, makeRoundPlan, stopRecord, deliveryManifest, defectFingerprint, parseWorkItems, affectedWorkItems } from '../src/governance.ts'
import { projectTask } from '../src/view.ts'

test('立项合同失败独立归类，终止未知时仍须精确对账', () => {
  const input = { reason: '立项补正失败', code: 'plan-contract-invalid' as const, calls: 3, steps: 11,
    maxCalls: 16, maxSteps: 80, artifacts: [], unknown: false }
  const stop = stopRecord(input)
  assert.equal(stop.category, 'planning')
  assert.deepEqual(stop.actions, ['resume', 'export'])
  assert.match(stop.conditions[0]!, /完整原旨需求及验收映射/)
  assert.deepEqual(stop.remaining, { calls: 13, steps: 69 })
  const unknown = stopRecord({ ...input, unknown: true })
  assert.deepEqual(unknown.actions, ['reconcile', 'export'])
  assert.ok(unknown.conditions.includes('核对精确执行身份和结果'))
  const t = task()
  assert.equal(projectTask({ ...t, stop, stopReason: input.reason }, []).stop.kind, 'planning')
})
import * as governance from '../src/governance.ts'
import type { Task, Plan, Check } from '../src/domain.ts'

const plan: Plan = { kind: 'change', factors: { files: 1, domains: 1, risk: 'none', parallel: false },
  scope: ['src/'], criteria: [{ id: 'a', text: '正确正文' }], checks: [{ id: 'unit', command: 'node', args: ['test.ts'] }], budget: 1 }
function task(): Task {
  return { id: 'task', revision: 4, source: 'test', sessionId: 'session', text: '原旨', status: 'stopped',
    archived: false, createdAt: '2026-11-23T00:00:00Z', plan: structuredClone(plan), grade: 'S1', phase: 'review',
    round: 2, criteriaVersion: 3, calls: 7, steps: 19, rejections: 3, rejectionBase: 1,
    attempts: [{ id: 'worker', role: 'work', round: 2, input: '施工', startAt: 'now', endAt: 'now',
      state: 'settled', childId: 'worker-child', output: '完整施工方案', stopReason: 'completed' }],
    artifacts: [{ id: 'v2', hash: 'content-hash', attemptId: 'worker', files: [{ path: 'src/a.ts', content: '正文' }], diff: 'diff' }],
    checks: [], reviews: [], proposals: [{ round: 2, at: 'now', body: '方案', attemptId: 'worker' }], negative: [],
    roundPlans: [makeRoundPlan({ round: 2, criteriaVersion: 3, scope: plan.scope, criteria: plan.criteria,
      checks: plan.checks, dependencies: ['v1'], gaps: ['a'], reason: '差距' })] }
}

test('停办采用显式code，旧签名不从任意中文推断恢复能力', () => {
  const input = { reason: '模型授权预算冲突证据', calls: 2, steps: 3, maxCalls: 16, maxSteps: 80, artifacts: [], unknown: false }
  assert.equal(stopRecord(input).category, 'unknown')
  assert.equal(stopRecord({ ...input, code: 'storage-failed' }).category, 'storage')
  assert.equal(stopRecord({ ...input, code: 'budget-exhausted' }).code, 'budget-exhausted')
  assert.deepEqual(stopRecord(input).actions, ['reconcile', 'export'])
  const exhausted = { ...input, calls: 16 }
  assert.equal(stopRecord(exhausted).category, 'unknown', '到达预算不替换直接错误')
  const work = stopRecord({ ...exhausted, code: 'work-contract-invalid' })
  assert.equal(work.category, 'quality')
  assert.ok(work.conditions.some(c => c.includes('扩容')))
})

test('完整派发快照固化Plan/hash、分轮、累计护栏与逐项验收', () => {
  assert.equal(typeof governance.buildAttemptSnapshot, 'function')
  const t = task()
  const snapshot = governance.buildAttemptSnapshot(t, { version: 'v2', maxCalls: 16, maxSteps: 80 })
  assert.deepEqual(snapshot.plan, plan)
  assert.equal(snapshot.planHash, governance.planFingerprint(plan))
  assert.equal(snapshot.criteriaVersion, 3)
  assert.equal(snapshot.roundPlan?.round, 2)
  assert.deepEqual(snapshot.usage, { calls: 7, steps: 19, rejections: 3, rejectionBase: 1,
    maxCalls: 16, maxSteps: 80, remaining: { calls: 9, steps: 61 } })
  assert.equal(snapshot.acceptance[0]!.status, 'todo')
  assert.equal(snapshot.context.dependencies[0]!.output, '完整施工方案')
  t.plan!.factors.risk = 'production'
  t.roundPlans![0]!.criteria[0]!.text = '修改'
  t.proposals[0]!.body = '修改'
  assert.equal(snapshot.plan!.factors.risk, 'none')
  assert.equal(snapshot.roundPlan!.criteria[0]!.text, '正确正文')
  assert.equal(snapshot.proposals[0]!.body, '方案')
  assert.deepEqual(snapshot.required, ['review'])
  assert.notEqual(governance.planFingerprint(t.plan!), snapshot.planHash)
})

test('快照保留精确非成果上下文版本，严格成果模式必须实际找到Artifact', () => {
  const t = task()
  for (const version of ['plan-hash', 'workItem.id', 'knowledge-id-hash']) {
    const snapshot = governance.buildAttemptSnapshot(t, { version })
    assert.equal(snapshot.version, version)
    assert.equal(snapshot.artifactHash, undefined)
    assert.equal(snapshot.acceptance[0]!.status, 'todo')
    assert.throws(() => governance.buildAttemptSnapshot(t, { version, requireArtifact: true }), /成果/)
  }
  assert.equal(governance.buildAttemptSnapshot(t, { version: 'v2', requireArtifact: true }).artifactHash, 'content-hash')
  assert.throws(() => governance.buildAttemptSnapshot({ ...t, artifacts: [] }, { requireArtifact: true }), /成果/)
})

test('快照使用关联旨意累计消耗，不将局部计数或修复段基线当作累计预算', () => {
  const t = task()
  t.lineage = { rootId: 'root', fingerprint: 'task-fingerprint' }
  const groupUsage = { rootId: 'root', taskIds: ['parent', 'task'], calls: 12, steps: 72, rejections: 5 }
  const snapshot = governance.buildAttemptSnapshot(t, { groupUsage, maxCalls: 16, maxSteps: 80 })
  assert.equal(snapshot.usage.calls, 12)
  assert.equal(snapshot.usage.steps, 72)
  assert.equal(snapshot.usage.rejections, 5)
  assert.equal(snapshot.usage.rejectionBase, 1)
  assert.equal(snapshot.usage.rootId, 'root')
  assert.deepEqual(snapshot.usage.taskIds, ['parent', 'task'])
  assert.deepEqual(snapshot.usage.remaining, { calls: 4, steps: 8 })
  groupUsage.taskIds.push('later')
  assert.deepEqual(snapshot.usage.taskIds, ['parent', 'task'])
  assert.throws(() => governance.buildAttemptSnapshot(t, { groupUsage: { ...groupUsage, calls: 0 } }), /累计/)
  assert.throws(() => governance.buildAttemptSnapshot(t, { groupUsage: { ...groupUsage, rootId: 'other' } }), /累计/)
  assert.throws(() => governance.buildAttemptSnapshot(t, { groupUsage: { ...groupUsage, taskIds: ['parent'] } }), /累计/)
})

test('快照验收不消费旧标准、自审、驳回或未知执行依赖', () => {
  const t = task()
  t.attempts.push({ ...t.attempts[0]!, id: 'reviewer', role: 'review', childId: 'review-child' })
  const review = { role: 'review' as const, attemptId: 'reviewer', version: 'v2', criteriaVersion: 3,
    verdict: 'pass' as const, body: '通过', reasons: [], items: [{ id: 'a', passed: true, evidence: ['artifact:v2'] }] }
  t.reviews = [review]
  assert.equal(governance.buildAttemptSnapshot(t).acceptance[0]!.status, 'pass')
  t.reviews[0]!.criteriaVersion = 2
  assert.equal(governance.buildAttemptSnapshot(t).acceptance[0]!.status, 'todo')
  t.reviews = [{ ...review, criteriaVersion: 3 }]
  t.attempts[1]!.childId = 'worker-child'
  assert.equal(governance.buildAttemptSnapshot(t).acceptance[0]!.status, 'todo')
  t.attempts[1]!.state = 'unknown'
  assert.equal(governance.buildAttemptSnapshot(t).context.dependencies.length, 1)
})

test('负证据绑定精确原文与版本，缺陷指纹不随临时身份变化', () => {
  assert.equal(typeof governance.bindNegativeEvidence, 'function')
  const t = task()
  const input = { attemptId: 'worker', version: 'v2', code: 'wrong-output', criteria: ['a'],
    approach: '原做法', reason: '判否原文'.repeat(200), rootCause: '缺少边界', alternative: '加入边界', evidence: ['artifact:v2'] }
  const negative = governance.bindNegativeEvidence(t, input)
  assert.equal(negative.reason, input.reason)
  assert.equal(negative.planHash, governance.planFingerprint(t.plan!))
  assert.equal(negative.bodyHash.length, 64)
  assert.equal(negative.round, 2)
  assert.equal(negative.fingerprint, governance.defectFingerprint({ code: input.code, criteria: ['a'], rootCause: input.rootCause }))
  assert.throws(() => governance.bindNegativeEvidence(t, { ...input, version: 'v1' }), /绑定/)
  assert.throws(() => governance.bindNegativeEvidence(t, { ...input, evidence: [] }), /证据/)
  assert.notEqual(negative.fingerprint, governance.defectFingerprint({ code: 'wrong-output', criteria: ['b'], rootCause: input.rootCause }))
})

test('裁变必须指向当前负证据并实质换方案，保留累计预算和旧历史', () => {
  assert.equal(typeof governance.makeRevisionDecision, 'function')
  const t = task()
  const negative = governance.bindNegativeEvidence(t, { attemptId: 'worker', version: 'v2', code: 'wrong-output',
    criteria: ['a'], approach: '旧方案', reason: '失败', rootCause: '根因', alternative: '新方案', evidence: ['artifact:v2'] })
  t.negative = [negative]
  const input = { actor: 'user' as const, reason: '依失败改验证', next: { ...plan, checks: [{ id: 'unit', command: 'node', args: ['new-test.ts'] }] },
    negative: [negative], evidence: [{ fingerprint: negative.fingerprint, bodyHash: negative.bodyHash, resolution: '新测试覆盖根因' }] }
  const decision = governance.makeRevisionDecision(t, input)
  assert.equal(decision.rejectionBase, 3)
  assert.equal(decision.calls, 7)
  assert.equal(decision.steps, 19)
  assert.equal(decision.previousPlanHash, negative.planHash)
  assert.throws(() => governance.makeRevisionDecision(t, { ...input, evidence: [] }), /证据/)
  assert.throws(() => governance.makeRevisionDecision(t, { ...input, next: { ...plan, factors: { ...plan.factors, files: 2 } } }), /实质/)
  assert.throws(() => governance.makeRevisionDecision(t, { ...input, next: { ...plan, budget: 2 } }), /实质/)
  assert.throws(() => governance.makeRevisionDecision(t, { ...input, next: plan, assignee: '新执行者', previousAssignee: '虚构执行者' }), /实质/)
  assert.throws(() => governance.makeRevisionDecision({ ...t, activeAttempt: 'worker' }, input), /在途/)
  assert.throws(() => governance.makeRevisionDecision(t, { ...input, next: { ...input.next, criteria: [{ id: 'a', text: '降低' }] } }), /验收/)
  assert.throws(() => governance.makeRevisionDecision({ ...t, negative: [] }, input), /证据/)
  assert.throws(() => governance.makeRevisionDecision(t, { ...input, negative: [{ ...negative, reason: '改写原文' }] }), /摘要/)
})

test('旧轮负证据必须从当时快照绑定，不能以当前方案洗掉历史', () => {
  const t = task()
  t.attempts[0]!.round = 1
  const input = { attemptId: 'worker', version: 'v2', code: 'wrong-output', criteria: ['a'],
    approach: '旧方案', reason: '失败', rootCause: '根因', alternative: '新方案', evidence: ['artifact:v2'] }
  assert.throws(() => governance.bindNegativeEvidence(t, input), /快照/)
})

test('尚未入成果台账的失败现场与开工前快照可绑定，不虚构成果或跨执行借用', () => {
  for (const binding of ['workspace-snapshot', 'before-snapshot'] as const) {
    const t = task()
    const snapshot = { ...t.artifacts[0]!, id: 'scene', attemptId: binding === 'before-snapshot' ? '' : 'worker' }
    t.artifacts = []
    if (binding === 'workspace-snapshot') t.workspaceSnapshot = snapshot
    else t.attempts[0]!.beforeSnapshot = snapshot
    const input = { attemptId: 'worker', version: 'scene', code: 'budget-exhausted', criteria: ['a'],
      approach: '当前施工', reason: '开工预算或越界', rootCause: '范围过大', alternative: '收敛范围', evidence: ['snapshot:scene'] }
    const negative = governance.bindNegativeEvidence(t, input)
    assert.equal(negative.binding, binding)
    assert.equal(negative.snapshotHash, snapshot.hash)
    assert.equal(negative.artifactHash, undefined)
    assert.deepEqual(t.artifacts, [])
    assert.throws(() => governance.bindNegativeEvidence(t, { ...input, evidence: ['artifact:scene'] }), /证据/)
    t.negative = [negative]
    const revision = { actor: 'user' as const, reason: '按现场收敛', next: { ...plan, scope: ['src/a.ts'] }, negative: [negative],
      evidence: [{ fingerprint: negative.fingerprint, bodyHash: negative.bodyHash, resolution: '缩小实际写入范围' }] }
    assert.equal(governance.makeRevisionDecision(t, revision).calls, 7)
    snapshot.hash = 'changed'
    assert.throws(() => governance.makeRevisionDecision(t, revision), /绑定/)
  }
  const t = task()
  t.workspaceSnapshot = { ...t.artifacts[0]!, id: 'other-scene', attemptId: 'other-worker' }
  t.artifacts = []
  assert.throws(() => governance.bindNegativeEvidence(t, { attemptId: 'worker', version: 'other-scene',
    code: 'scope', criteria: ['a'], approach: '当前施工', reason: '失败', rootCause: '越界', alternative: '收敛', evidence: ['snapshot:other-scene'] }), /绑定/)
})

test('快照reject保留失败状态，高等级须两独立审方，计划键顺序不影响摘要', () => {
  const t = task()
  t.grade = 'L'
  t.attempts.push({ ...t.attempts[0]!, id: 'reviewer', role: 'review', childId: 'review-child' })
  t.reviews = [{ role: 'review', attemptId: 'reviewer', version: 'v2', criteriaVersion: 3, verdict: 'pass',
    body: '通过', reasons: [], items: [{ id: 'a', passed: true, evidence: ['artifact:v2'] }] }]
  assert.equal(governance.buildAttemptSnapshot(t).acceptance[0]!.status, 'todo')
  t.reviews[0]!.verdict = 'reject'
  assert.equal(governance.buildAttemptSnapshot(t).acceptance[0]!.status, 'fail')
  assert.equal(governance.planFingerprint(plan), governance.planFingerprint({ budget: plan.budget,
    checks: plan.checks, criteria: plan.criteria, scope: plan.scope, factors: plan.factors, kind: plan.kind }))
})

test('检查配置、命令、标准、后续失败及同版本不同purpose分别失效', () => {
  const spec = { id: 'unit', command: 'node', args: [], paths: ['src/'], criteria: ['a'], configurationHash: 'config' }
  const check: Check = { id: 'unit', command: 'node', args: [], version: 'v1', exitCode: 0, output: 'ok',
    at: 'now', purpose: 'execution', configurationHash: 'config' }
  const base = { specs: [spec], checks: [check], fromVersion: 'v1', toVersion: 'v2', changedPaths: [] }
  assert.equal(governance.invalidateChecks(base).reusable.length, 1)
  assert.equal(governance.invalidateChecks({ ...base, invalidatedCriteria: ['a'] }).reusable.length, 0)
  assert.equal(governance.invalidateChecks({ ...base, specs: [{ ...spec, configurationHash: 'changed' }] }).reusable.length, 0)
  assert.equal(governance.invalidateChecks({ ...base, checks: [check, { ...check, exitCode: 1 }] }).reusable.length, 0)
  assert.equal(governance.invalidateChecks({ ...base, checks: [check, { ...check, purpose: 'review' }] }).reusable.length, 2)
  assert.equal(governance.invalidateChecks({ ...base, previousSpecs: [{ ...spec, paths: ['old/'] }] }).reusable.length, 0)
  assert.equal(governance.invalidateChecks({ ...base, changedPaths: ['src/nested/a.ts'] }).reusable.length, 0)
  assert.equal(governance.invalidateChecks({ ...base, specs: [{ ...spec, paths: ['src/*.ts'] }],
    changedPaths: ['src/a.ts'] }).reusable.length, 0)
  assert.equal(governance.invalidateChecks({ ...base, specs: [{ ...spec, paths: ['src/../other.ts'] }],
    changedPaths: ['other.ts'] }).reusable.length, 0)
})

test('最终验收证据必须绑定非空版本且不能引用已失败检查', () => {
  const input = { original: '原旨', version: 'v2', hash: 'content-hash', cwd: '/tmp/work', files: ['src/a.ts'], criteriaVersion: 3,
    criteria: plan.criteria, items: [{ id: 'a', passed: true, evidence: ['check:unit'] }], risks: [], followUps: [] }
  assert.throws(() => deliveryManifest({ ...input, version: '' }), /版本/)
  assert.throws(() => deliveryManifest({ ...input, evidence: { checks: [
    { id: 'unit', command: 'node', args: [], version: 'v2', exitCode: 1, at: 'now', output: '失败' },
  ] } }), /验收/)
  assert.throws(() => deliveryManifest({ ...input, evidence: { checks: [] } }), /验收/)
})

test('检查失效只复用显式完备且未变的依赖，失败和未知依赖必须复跑', () => {
  assert.equal(typeof governance.invalidateChecks, 'function')
  const check = (id: string): Check => ({ id, command: 'node', args: [], version: 'v1', exitCode: 0, output: 'ok',
    at: 'now', purpose: 'review', configurationHash: 'config' })
  const specs = [
    { id: 'a', command: 'node', args: [], paths: ['src/a.ts'], configurationHash: 'config' },
    { id: 'b', command: 'node', args: [], paths: ['src/b.ts'], configurationHash: 'config' },
    { id: 'c', command: 'node', args: [], paths: [], dependsOn: ['a'], configurationHash: 'config' },
    { id: 'unknown', command: 'node', args: [] },
  ]
  const result = governance.invalidateChecks({ specs, checks: specs.map(s => check(s.id)), fromVersion: 'v1', toVersion: 'v2',
    changedPaths: ['src/a.ts'] })
  assert.deepEqual(result.pending.map(s => s.id), ['a', 'c', 'unknown'])
  assert.equal(result.reusable[0]!.check.id, 'b')
  assert.equal(result.reusable[0]!.check.version, 'v2')
  assert.equal(result.reusable[0]!.sourceVersion, 'v1')
  assert.equal(governance.invalidateChecks({ specs, checks: [{ ...check('b'), exitCode: 1 }], fromVersion: 'v1', toVersion: 'v2',
    changedPaths: [] }).reusable.length, 0)
  assert.throws(() => governance.invalidateChecks({ specs: [{ ...specs[0]!, dependsOn: ['a'] }], checks: [], fromVersion: 'v1', toVersion: 'v2',
    changedPaths: [] }), /循环/)
})

test('manifest拒绝冲突验收，风险和后续从绑定最终版的真实检查与评审生成', () => {
  const input = { original: '原旨', version: 'v2', hash: 'content-hash', cwd: '/tmp/work', files: ['src/a.ts'], criteriaVersion: 3,
    criteria: plan.criteria, items: [{ id: 'a', passed: true, evidence: ['artifact:v2'] }], risks: [], followUps: [] }
  assert.throws(() => deliveryManifest({ ...input, items: [...input.items, { id: 'a', passed: false, evidence: ['check:bad'] }] }), /验收/)
  const manifest = deliveryManifest({ ...input, evidence: {
    checks: [{ id: 'bad', command: 'node', args: [], version: 'v2', exitCode: 1, at: 'now', output: '失败' }],
    reviews: [{ role: 'review', attemptId: 'reviewer', version: 'v2', criteriaVersion: 3, verdict: 'pass',
      body: '通过但部署未验', reasons: ['逐项通过'], limitations: ['部署未验'], items: input.items }],
    findings: [{ version: 'v2', source: 'check:bad', risk: '线上环境未验', followUp: '补线上验证' },
      { version: 'v1', source: 'check:bad', risk: '历史风险' }],
  } })
  assert.ok(manifest.risks.includes('线上环境未验'))
  assert.ok(manifest.risks.includes('部署未验'))
  assert.ok(manifest.followUps.includes('补线上验证'))
  assert.ok(!manifest.risks.includes('历史风险'))
  assert.ok(!manifest.risks.includes('逐项通过'))
})

test('验收修订保留旧版本、原因并使同标识旧结论失效', () => {
  const old = [{ id: 'a', text: '旧标准' }]
  const revision = reviseCriteria(old, [{ id: 'a', text: '新标准' }], '补齐原旨', 1, 'user')
  assert.deepEqual(revision.previous, old)
  assert.deepEqual(revision.invalidated, ['a'])
  assert.equal(revision.version, 2)
  assert.throws(() => reviseCriteria(old, [], '', 1, 'work'), /验收/)
})

test('分轮计划绑定验收版本、前置成果和未满足要求', () => {
  const result = makeRoundPlan({ round: 2, criteriaVersion: 3, scope: ['a.txt'], criteria: [{ id: 'a', text: '正文' }],
    checks: [], dependencies: ['v1'], gaps: ['a'], reason: '验收差距' })
  assert.equal(result.criteriaVersion, 3)
  assert.deepEqual(result.gaps, ['a'])
  assert.throws(() => makeRoundPlan({ ...result, gaps: ['不存在'] }), /验收/)
})

test('故障指纹忽略临时执行身份但保持不同缺陷区分', () => {
  assert.equal(defectFingerprint('验证失败 12345678-abcd-abcd-abcd-123456789abc'), defectFingerprint('验证失败 87654321-abcd-abcd-abcd-123456789abc'))
  assert.notEqual(defectFingerprint('范围越界'), defectFingerprint('模型缺失'))
  const stop = stopRecord({ phase: 'work', reason: '模型不可用', calls: 2, steps: 3, maxCalls: 16, maxSteps: 80, artifacts: ['v1'], unknown: true })
  assert.equal(stop.category, 'capability')
  assert.deepEqual(stop.actions, ['reconcile', 'export'])
})

test('子任务依赖拒绝循环、越界和未覆盖验收', () => {
  const scope = ['src/']
  const criteria = [{ id: 'a', text: '代码' }]
  assert.throws(() => parseWorkItems([{ id: 'x', role: '工部尚书', scope: ['src/'], criteria: ['a'], dependsOn: ['x'], goal: '实现' }], scope, criteria), /循环/)
  const items = parseWorkItems([{ id: 'x', role: '工部尚书', scope: ['src/'], criteria: ['a'], dependsOn: [], goal: '实现' }], scope, criteria)
  assert.equal(items[0]!.role, '工部尚书')
  assert.deepEqual(affectedWorkItems([...items,
    { ...items[0]!, id: 'y', criteria: ['b'], dependsOn: ['x'] },
    { ...items[0]!, id: 'z', criteria: ['c'], dependsOn: [] },
  ], ['a']), ['x', 'y'])
})

test('交付清单逐项绑定最终版本、保留风险与后续', () => {
  const manifest = deliveryManifest({ original: '改正文', version: 'v1', hash: 'hash', cwd: '/tmp/work',
    files: ['a.txt'], criteriaVersion: 2, criteria: [{ id: 'a', text: '正确正文' }],
    items: [{ id: 'a', passed: true, evidence: ['artifact:v1'] }], risks: ['待用户合并'], followUps: ['发布待授权'] })
  assert.equal(manifest.acceptance[0]!.version, 'v1')
  assert.deepEqual(manifest.risks, ['待用户合并'])
  assert.throws(() => deliveryManifest({ ...manifest, original: '改', files: [], criteria: [{ id: 'a', text: 'x' }], items: [] }), /验收/)
})
