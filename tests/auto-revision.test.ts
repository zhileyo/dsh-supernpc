import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { Pipeline, type RunInput, type Runner } from '../src/pipeline.ts'
import { Store } from '../src/store.ts'
import { bindModelPlan, bindModelRevision, modelContract, mergeDraft, ModelContractError } from '../src/model-contract.ts'
import { parsePlan, type Task, type Plan } from '../src/domain.ts'
import { planFingerprint, buildAttemptSnapshot, bindNegativeEvidence } from '../src/governance.ts'
import { modelRevisionOrder } from '../src/documents.ts'

const original = '实现精确小数加法，验证 1+1.10+1.01 并交付'
const command = { command: process.execPath, args: ['-e', "require('node:assert').equal(require('node:fs').readFileSync('sum.txt','utf8'),'3.11')"] }
const draft = (text = '计算结果为3.11') => ({
  kind: 'change', factors: { files: 1, domains: 1, risk: 'none', parallel: false }, scope: ['sum.txt'],
  criteria: [{ text, requirements: [1], checks: [command], observations: [] }],
  proposal: { changes: '用浮点累加计算', verification: '独立执行小数加法检查', done: '结果符合原旨并通过独立验收' },
  workItems: [{ role: '工部尚书', scope: ['sum.txt'], criteria: [1], dependsOn: [], goal: '计算并写入结果' }],
})
const revised = (task: Task) => ({
  factors: task.plan!.factors, scope: task.plan!.scope, checks: task.plan!.checks.map(c => ({ command: c.command, args: c.args })),
  proposal: { ...task.plan!.proposal!, changes: '用整数缩放后累加计算' },
  workItems: task.plan!.workItems!.map(w => ({ role: w.role, scope: w.scope, criteria: [1], dependsOn: [], goal: w.goal })),
})
const judgment = (pass: boolean, reason = '核对原旨、实际结果和独立检查') => ({
  intent: 'change', coversOriginal: true, items: [{ passed: pass, reason }], observations: [], limitations: [],
})

test('中书纠错保护用户验收和未封驳项，原旨及映射不变', () => {
  const fixed = bindModelPlan(draft('计算结果为3.12'), original, 'XL')
  const task = { plan: fixed } as Task
  const correction = { ...revised(task), criteriaCorrections: [{ criterion: 1, text: '计算结果为3.11', reason: '独立核算与原旨要求一致' }] }
  const context = { criteriaOwner: 'plan' as const, negative: [{ criteria: ['a1'] }] as any }
  const next = bindModelRevision(correction, fixed, original, 'XL', context)
  const prompt = modelRevisionOrder({ ...task, text: original, criteriaOwner: 'plan', negative: [] }, [])
  assert.match(prompt, /criteriaCorrections/)
  assert.match(prompt, /有据纠错后的新版标准/)
  assert.doesNotMatch(prompt, /原旨、标准、独立质量门与权限不变|证明其固定验收标准/)
  assert.equal(next.acceptance!.criteriaVersion, 2)
  assert.equal(fixed.criteria[0]!.text, '计算结果为3.12')
  assert.deepEqual(next.acceptance!.requirements, fixed.acceptance!.requirements)
  assert.deepEqual(next.criteria[0]!.requirementIds, fixed.criteria[0]!.requirementIds)
  assert.throws(() => bindModelRevision(correction, fixed, original, 'XL'), /用户标准不可改/)
  assert.throws(() => bindModelRevision(correction, fixed, original, 'XL', { ...context, criteriaOwner: 'user' }), /用户标准不可改/)
  assert.throws(() => bindModelRevision(correction, fixed, original, 'XL', { ...context, negative: [] }), /当前独立封驳/)
  const badChecks = { ...correction, checks: [] }
  let issues: ModelContractError['issues'] = []
  assert.throws(() => bindModelRevision(badChecks, fixed, original, 'XL', context), error => {
    assert.ok(error instanceof ModelContractError)
    issues = error.issues
    return true
  })
  const merged = mergeDraft(badChecks, { checks: [command], criteriaCorrections: [], proposal: { changes: '污染合法方案' } }, issues)
  const correctedAfterPatch = bindModelRevision(merged, fixed, original, 'XL', context)
  assert.equal(correctedAfterPatch.criteria[0]!.text, '计算结果为3.11', '检查补正不能回退已合法纠错')
  assert.equal(correctedAfterPatch.proposal!.changes, correction.proposal.changes)
  const withObservation = bindModelPlan({ ...draft(), criteria: [{ ...draft().criteria[0]!, observations: ['结果3.12'] }] }, original, 'XL')
  const observed = { ...revised({ plan: withObservation } as Task),
    observationCorrections: [{ observation: 1, text: '结果3.11', reason: '原旨和门下核算依据' }] }
  const correctedObservation = bindModelRevision(observed, withObservation, original, 'XL', context)
  assert.equal(correctedObservation.acceptance!.criteriaVersion, 2)
  assert.equal(correctedObservation.observations![0]!.text, '结果3.11')
  assert.deepEqual(correctedObservation.criteria, withObservation.criteria)
  assert.throws(() => bindModelRevision({ ...observed, criteriaCorrections: [
    { criterion: 2, text: '无关项', reason: '无依据' },
  ] }, withObservation, original, 'XL', context), /当前独立封驳/)
})

test('重拟已绑定结果重开台账后复用原派单来源与负证据，不再调用模型', async () => {
  const home = mkdtempSync(join(tmpdir(), 'npc-revision-bound-'))
  let store = new Store(home)
  const fixed = bindModelPlan(draft('计算结果为3.12'), original, 'XL')
  let task = store.intake({ source: 'bound-revision', sessionId: 's', text: original, plan: fixed })
  const version = `plan-${createHash('sha256').update(JSON.stringify(fixed)).digest('hex')}`
  task = { ...task, criteriaOwner: 'plan', grade: 'XL', phase: 'work', status: 'running' }
  const gate = { id: 'gate', role: 'gate' as const, round: 1, startAt: 'now', input: '', resultVersion: version,
    snapshot: buildAttemptSnapshot(task), childId: 'independent', state: 'settled' as const, stopReason: 'completed',
    termination: 'confirmed' as const }
  task.attempts = [gate]
  const negative = bindNegativeEvidence(task, { attemptId: gate.id, version, code: 'review-rejected', criteria: ['a1'],
    reason: '算术错误', rootCause: '正确结果3.11', approach: fixed.proposal!.changes, alternative: '纠正生成标准',
    evidence: [`plan:${version}`, 'attempt:gate'] })
  task = store.save({ ...task, planRejected: true, negative: [negative], rejections: 1, round: 2 }, 'fixture')
  let calls = 0
  const runner: Runner = { outputContract: modelContract, async run(input) {
    calls++
    input.onTerminated?.()
    return { childId: input.attemptId, stopReason: 'completed', output: '纠正标准', structured: {
      ...revised(task), criteriaCorrections: [{ criterion: 1, text: '计算结果为3.11', reason: '独立核算依据' }],
    } }
  } }
  const invoke = () => {
    const pipeline = new Pipeline(store, runner, { allowedChecks: [] }) as unknown as {
      contractCall(task: Task, role: 'plan', prompt: string, signal: AbortSignal, cwd: undefined,
        validate: (result: { structured?: unknown }) => Plan): Promise<Plan>
    }
    return pipeline.contractCall(store.get(task.id), 'plan', '封驳纠错', new AbortController().signal,
      undefined, result => parsePlan(result.structured, { original }))
  }
  try {
    const first = await invoke()
    store.close()
    store = new Store(home)
    const second = await invoke()
    assert.deepEqual(second, first)
    assert.equal(calls, 1)
    assert.equal(second.acceptance!.criteriaVersion, 2)
    const saved = store.get(task.id).attempts.at(-1)!
    assert.equal(saved.revisionContext!.criteriaOwner, 'plan')
    assert.deepEqual(saved.revisionContext!.negative, [negative])
    assert.equal(saved.snapshot!.plan!.criteria[0]!.text, '计算结果为3.12')
    assert.equal((saved.modelOutput as any).criteriaCorrections[0].text, '计算结果为3.11')
  } finally { store.close(); rmSync(home, { recursive: true, force: true }) }
})

for (const [mode, requestedGrade] of [
  ['correction', 'XL'], ['escalation', 'XL'], ['escalation', 'M'], ['early', 'M'], ['unchanged', 'XL'], ['risk', 'XL'], ['budget', 'XL'],
] as const) {
  test(`封驳主动处理：${mode}/${requestedGrade}，预算历史及独立质量门保留`, async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'npc-auto-revision-')))
    const cwd = join(home, 'repo')
    execFileSync('git', ['init', '--quiet', cwd])
    let store = new Store(join(home, 'state'))
    const task = store.intake({ source: 'auto-revision', sessionId: 's', text: original, cwd, requestedGrade })
    const calls: RunInput[] = []
    const failCount = mode === 'early' ? 2 : 3
    let plans = 0, approvals = 0, works = 0
    const runner: Runner = { outputContract: modelContract, async run(input) {
      calls.push(input)
      input.onTerminated?.()
      const current = store.get(task.id)
      let structured: unknown
      if (input.role === 'plan') {
        plans++
        if (plans === 1) structured = draft(mode === 'correction' ? '计算结果为3.12' : undefined)
        else if (mode === 'correction') structured = { ...revised(current),
          criteriaCorrections: [{ criterion: 1, text: '计算结果为3.11', reason: '门下核算1+1.10+1.01=3.11，修正中书算术错误' }] }
        else {
          assert.equal(current.rejections, failCount)
          assert.equal(works, failCount, '阈值后的原方案施工前必须先裁变')
          const negatives = current.negative.filter((n): n is any => 'bodyHash' in n)
            .filter(n => n.planHash === planFingerprint(current.plan!))
          structured = { ...revised(current), resolutions: negatives.map((n, i) => ({
            negative: i + 1, resolution: `${n.rootCause}：将用浮点累加计算改为用整数缩放后累加计算`,
            previous: '用浮点累加计算', next: '用整数缩放后累加计算',
          })) }
          if (mode === 'unchanged') structured = { ...structured as object, proposal: current.plan!.proposal,
            workItems: revised(current).workItems.map(w => ({ ...w, goal: '仅换目标措辞，不变分工和实现' })) }
          if (mode === 'risk') structured = { ...structured as object, factors: { ...current.plan!.factors, risk: 'production' } }
        }
      } else if (input.role === 'work') {
        works++
        writeFileSync(join(input.cwd!, 'sum.txt'), mode === 'correction' || works > failCount ? '3.11' : '3.12')
        structured = { status: 'completed' }
      } else if (input.role === 'gate' && input.version!.startsWith('plan-')) {
        approvals++
        structured = mode === 'correction' && approvals === 1 ? judgment(false, '中书验收算术错误：应为3.11') : judgment(true)
      } else {
        structured = judgment(mode === 'correction' || works > failCount, '原方案浮点结果错误，需要整数缩放')
      }
      return { childId: input.attemptId, output: '实际回报', structured, stopReason: 'completed' }
    } }
    const pipeline = new Pipeline(store, runner, { allowedChecks: [], maxCalls: mode === 'budget' ? 5 : 30,
      sameDefectLimit: mode === 'early' ? 2 : 3 })
    try {
      await pipeline.run(task.id)
      const result = store.get(task.id)
      if (mode === 'correction' || mode === 'escalation' || mode === 'early') {
        assert.equal(result.status, 'delivered', result.stopReason)
        assert.ok(result.reviews.some(r => r.role === 'review' && r.verdict === 'pass'))
        if (requestedGrade === 'XL') {
          assert.ok(result.reviews.some(r => r.role === 'gate' && r.verdict === 'pass'))
          assert.ok(result.attempts.some(a => a.role === 'audit'))
        } else {
          assert.equal(result.attempts.some(a => a.role === 'gate' || a.role === 'audit'), false, '普通M仍只走刑部')
        }
      } else assert.equal(result.status, 'stopped')
      if (mode === 'correction') {
        assert.equal(result.criteriaVersion, 2)
        assert.equal(result.criteriaRevisions![0]!.actor, 'plan')
        assert.equal(result.criteriaRevisions![0]!.previous[0]!.text, '计算结果为3.12')
        assert.deepEqual(calls.slice(0, 5).map(c => c.role), ['plan', 'gate', 'plan', 'gate', 'work'])
        assert.equal(result.rejections, 1)
        assert.equal(result.planReviews![0]!.criteriaVersion, 1)
        assert.equal(result.planReviews![1]!.criteriaVersion, 2)
      } else {
        assert.equal(result.rejections, failCount)
        assert.equal(result.negative.length, failCount)
        if (mode === 'escalation' || mode === 'risk' || mode === 'early') {
          assert.equal(result.rejectionBase, failCount)
          assert.equal(result.circuit, undefined)
          const decision = result.planChanges!.at(-1)! as any
          assert.equal(decision.actor, 'plan')
          assert.equal(decision.evidence.length, failCount)
          assert.equal(decision.rejections, failCount)
          assert.ok(result.calls > decision.calls || mode === 'risk')
        } else assert.equal(result.rejectionBase ?? 0, 0)
        if (mode === 'unchanged') {
          assert.equal(works, 3)
          assert.equal(plans, 4, '无实质裁变最多补正两次，不重置断路')
          assert.match(result.stopReason!, /机械重置|已封驳的方案/)
        }
        if (mode === 'risk') {
          assert.equal(works, 3)
          assert.equal(result.stop!.code, 'authorization-required')
        }
        if (mode === 'budget') {
          assert.equal(works, 3)
          assert.equal(result.stop!.code, 'budget-exhausted')
        }
      }
      assert.equal(result.calls, result.attempts.length + (result.commandCalls ?? 0))
      assert.equal(result.activeAttempt, undefined)
      if (mode === 'budget') {
        pipeline.expandBudget(task.id, 30, 80, '测试管理员扩容')
        store.close()
        store = new Store(join(home, 'state'))
        const resumed = new Pipeline(store, runner, { allowedChecks: [], maxCalls: 30 })
        await resumed.resume(task.id, 'system')
        const final = store.get(task.id)
        assert.equal(final.status, 'delivered', final.stopReason)
        assert.equal(final.rejections, 3)
        assert.equal(final.rejectionBase, 3)
        assert.ok(final.calls > result.calls)
        assert.deepEqual(final.negative, result.negative)
        assert.deepEqual(final.attempts.slice(0, result.attempts.length), result.attempts)
        const revision = final.attempts.findLast(a => a.role === 'plan')!
        assert.equal(revision.revisionContext!.criteriaOwner, 'plan')
        assert.equal(revision.revisionContext!.negative.length, 3)
      }
    } finally { store.close(); rmSync(home, { recursive: true, force: true }) }
  })
}
