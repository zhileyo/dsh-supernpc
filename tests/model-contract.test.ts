import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { assertObjectJsonSchema } from '@deepseek-ai/dsh-tools'
import { bindModelPlan, bindModelRevision, bindModelReview, bindModelWork, bindModelResearch, bindModelKnowledge, draftSchemaFor, mergeDraft, modelContract, modelRequirements, ModelContractError } from '../src/model-contract.ts'
import { Pipeline, type RunInput, type RunResult } from '../src/pipeline.ts'
import { Store } from '../src/store.ts'
import { parsePlan, type Plan, type Task } from '../src/domain.ts'
import { planOrder } from '../src/documents.ts'
import { fixtureProposal } from './fixture-contract.ts'
import { validateResearch } from '../src/research.ts'

const original = '做一个🌦️页面\n\n保留分工、预算、自测与独立验收；完成交旨'
const answerDraft = () => ({
  kind: 'answer', factors: { files: 0, domains: 1, risk: 'none', parallel: false }, scope: [],
  criteria: [
    { text: '回答功能要求', requirements: [1], checks: [], observations: ['核对正文功能'] },
    { text: '回答全部流程要求', requirements: [2], checks: [], observations: ['核对正文流程'] },
  ],
})
const reviewDraft = () => ({
  intent: 'answer', coversOriginal: true,
  items: [{ passed: true, reason: '核对实际回答功能' }, { passed: true, reason: '核对实际回答流程' }],
  observations: [{ passed: true, output: '实际正文包含功能' }, { passed: true, output: '实际正文包含流程' }],
  limitations: [],
})
const taskFor = (plan: Plan) => ({ plan, checks: [], criteriaVersion: 1,
  artifacts: [{ id: 'current', hash: 'hash' }] }) as unknown as Task

test('全部新草案和局部补正 schema 通过真实 SDK 校验，不要求确定性元数据', () => {
  for (const role of ['plan', 'work', 'review', 'gate', 'audit', 'research', 'knowledge']) {
    for (const correction of [false, true]) assertObjectJsonSchema(draftSchemaFor(role, correction)!)
  }
  const serialized = JSON.stringify(draftSchemaFor('plan'))
  assert.doesNotMatch(serialized, /criteriaVersion|requirementIds|checkIds|observationIds|"id"|"acceptance"/)
  assert.doesNotMatch(JSON.stringify(draftSchemaFor('review')), /"version"|"evidence"|"id"|"verdict"|"body"|"reasons"/)
  assert.deepEqual((draftSchemaFor('review', true)!.properties!.items as any).items.required, [])
  assertObjectJsonSchema(draftSchemaFor('plan', false, true)!)
  assertObjectJsonSchema(draftSchemaFor('plan', true, true)!)
  assert.doesNotMatch(JSON.stringify(draftSchemaFor('plan', false, true)), /"acceptance"|"kind"|"observations"|"id"/)
})

test('查证来源和经验候选身份由宿主绑定，引用原文和语义版本仍须真实匹配', () => {
  const sources = [{ id: 'source:hash', url: 'https://example.com', fetchedAt: new Date().toISOString(),
    hash: 'hash', body: 'SDK 0.2.2-rc.5 是本次核对版本' }]
  const bound = bindModelResearch({ claims: [{ source: 1, quote: sources[0]!.body, version: '0.2.2-rc.5' }] }, sources)
  validateResearch(bound, sources)
  assert.equal(bound.claims[0]!.sourceId, 'source:hash')
  assert.throws(() => bindModelResearch({ claims: [{ source: 2, quote: sources[0]!.body, version: '0.2.2-rc.5' }] }, sources), /范围 1～1/)
  assert.throws(() => validateResearch(bindModelResearch({
    claims: [{ source: 1, quote: '编造的版本依据 0.2.2-rc.5', version: '0.2.2-rc.5' }],
  }, sources), sources), /绑定来源正文/)
  const knowledge = bindModelKnowledge({ verdict: 'reject', reason: '适用范围缺少原文依据', evidence: [1] },
    { candidateId: 'candidate', bodyHash: 'current-hash' }, ['candidate:current-hash'])
  assert.equal(knowledge.candidateId, 'candidate')
  assert.equal(knowledge.bodyHash, 'current-hash')
  assert.deepEqual(knowledge.evidence, ['candidate:current-hash'])
  assert.throws(() => bindModelKnowledge({ verdict: 'pass', reason: '核对', evidence: [2] },
    { candidateId: 'candidate', bodyHash: 'hash' }, ['candidate:hash']), /范围 1～1/)
})

test('宿主覆盖完整原旨、空行与 emoji 位置，需求编号仅供模型选择', () => {
  const before = answerDraft()
  const plan = bindModelPlan(before, original)
  assert.equal(plan.acceptance!.original, original)
  assert.equal(plan.acceptance!.criteriaVersion, 1)
  assert.deepEqual(plan.acceptance!.requirements, modelRequirements(original))
  for (const r of plan.acceptance!.requirements) assert.equal(original.slice(r.start, r.end), r.text)
  assert.deepEqual(plan.criteria.map(c => c.requirementIds), [['r1'], ['r2']])
  assert.deepEqual(before, answerDraft(), '宿主不得覆盖模型原草案')
})

test('原旨与系统说明清晰分隔，模型输入不含版本及需求复制要求', () => {
  const prompt = planOrder({ task: { text: original, cwd: '/project' } as Task, allowed: [], modelDraft: true })
  assert.ok(prompt.includes(`用户原旨：${JSON.stringify(original)}`))
  assert.doesNotMatch(prompt, /criteriaVersion 首版1|requirements 每项给 id、text|每条给 id 与 text/)
})

test('漏流程需求仍拒绝，补正只开放需求对应关系和追加条目', () => {
  const draft = answerDraft()
  draft.criteria[1]!.requirements = [1]
  let issues: ModelContractError['issues'] = []
  assert.throws(() => bindModelPlan(draft, original), (error: unknown) => {
    assert.ok(error instanceof ModelContractError)
    assert.match(error.message, /遗漏需求编号：2/)
    issues = error.issues
    return true
  })
  const patched = mergeDraft(draft, {
    kind: 'change', scope: ['unwanted.txt'],
    criteria: [{ text: '删改已合法标准', requirements: [1] }, { requirements: [2] }],
  }, issues)
  const plan = bindModelPlan(patched, original)
  assert.equal(plan.kind, 'answer')
  assert.deepEqual(plan.scope, [])
  assert.equal(plan.criteria[0]!.text, '回答功能要求')
  assert.deepEqual(plan.criteria[1]!.requirementIds, ['r2'])
})

test('同一检查复用一份合同，验收和子任务标识由宿主稳定生成', () => {
  const check = { command: process.execPath, args: ['--check', 'app.mjs'] }
  const draft = { ...answerDraft(), kind: 'change', scope: ['app.mjs'], proposal: fixtureProposal,
    criteria: answerDraft().criteria.map(c => ({ ...c, checks: [check] })),
    workItems: [{ role: '工部尚书', scope: ['app.mjs'], criteria: [1, 2], dependsOn: [], goal: '实现' }] }
  const plan = bindModelPlan(draft, original)
  assert.equal(plan.checks.length, 1)
  assert.deepEqual(plan.criteria.map(c => c.checkIds), [['c1'], ['c1']])
  assert.deepEqual(plan.workItems![0]!.criteria, ['a1', 'a2'])
  assert.equal(plan.workItems![0]!.id, 'w1')
  assert.throws(() => bindModelPlan({ ...draft, workItems: [{ ...draft.workItems[0], dependsOn: [1] }] }, original), /依赖|子任务/)
})

test('下旨 XL 的必要方案和分工在草案阶段补正，不到开工才停办', () => {
  const draft = { ...answerDraft(), kind: 'change', scope: ['app.mjs'],
    criteria: answerDraft().criteria.map(c => ({ ...c, checks: [{ command: process.execPath, args: ['--check', 'app.mjs'] }] })) }
  assert.throws(() => bindModelPlan(draft, original, 'XL'), /proposal.*前置结构化方案/)
  assert.throws(() => bindModelPlan({ ...draft, proposal: fixtureProposal }, original, 'XL'), /workItems.*子任务编成/)
})

test('封驳重拟由宿主保留固定原旨、验收版本和映射，模型仅调整命令与分工', () => {
  const draft = { ...answerDraft(), kind: 'change', scope: ['app.mjs'],
    criteria: answerDraft().criteria.map(c => ({ ...c, checks: [{ command: process.execPath, args: ['--check', 'app.mjs'] }] })) }
  const fixed = bindModelPlan(draft, original)
  fixed.acceptance!.criteriaVersion = 2
  fixed.criteria[0]!.id = 'fixed-ac'
  const revision = {
    factors: draft.factors, scope: ['app.mjs'], checks: [{ command: process.execPath, args: ['--check', 'app.mjs'] }],
    proposal: fixtureProposal,
    workItems: [{ role: '工部尚书', scope: ['app.mjs'], criteria: [1, 2], dependsOn: [], goal: '按原标准改进实现' }],
  }
  const next = bindModelRevision(revision, fixed, original, 'XL')
  assert.deepEqual(next.acceptance, fixed.acceptance)
  assert.equal(next.acceptance!.criteriaVersion, 2)
  assert.deepEqual(next.criteria, fixed.criteria)
  assert.equal(next.workItems![0]!.criteria[0], 'fixed-ac')
  assert.throws(() => bindModelRevision({ ...revision, checks: [] }, fixed, original, 'XL'), /不能删除验收检查/)
  assert.throws(() => bindModelRevision({ ...revision, criteria: [] }, fixed, original, 'XL'), /模型无需填写此字段/)
})

test('评审只填判断与论据，由宿主汇总正文和绑定本版引用，原回报保持不变', () => {
  const task = taskFor(bindModelPlan(answerDraft(), original))
  const draft = reviewDraft()
  const before = structuredClone(draft)
  const review = bindModelReview(draft, task, 'current', false)
  assert.equal(review.version, 'current')
  assert.equal(review.verdict, 'pass')
  assert.deepEqual(review.items[0], { id: 'a1', passed: true, evidence: ['artifact:current', 'observation:o1'] })
  assert.match(review.body, /a1：核对实际回答功能/)
  assert.deepEqual(draft, before)
})

test('缺失、失败、旧版本、自测、参数改变或中断的检查均不能支持通过', () => {
  const check = { command: process.execPath, args: ['--check', 'app.mjs'] }
  const plan = bindModelPlan({ ...answerDraft(), kind: 'change', scope: ['app.mjs'],
    criteria: answerDraft().criteria.map(c => ({ ...c, checks: [check] })) }, original)
  const valid = { ...plan.checks[0]!, version: 'current', purpose: 'review' as const, exitCode: 0, output: '实际结果',
    isolation: { backend: 'macos-seatbelt' as const, cwd: '/verification', inputHash: 'hash' }, at: new Date().toISOString() }
  for (const checks of [[], [{ ...valid, exitCode: 1 }], [{ ...valid, version: 'old' }],
    [{ ...valid, purpose: 'execution' }], [{ ...valid, args: ['--version'] }], [{ ...valid, interrupted: 'timeout' }],
    [{ ...valid, isolation: { ...valid.isolation, inputHash: 'old-hash' } }]]) {
    const task = { ...taskFor(plan), checks } as Task
    assert.throws(() => bindModelReview(reviewDraft(), task, 'current', false), /成功的独立执行证据/)
  }
  const task = { ...taskFor(plan), checks: [valid] }
  assert.equal(bindModelReview(reviewDraft(), task, 'current', false).verdict, 'pass')
})

test('负观察与通过不相容，封驳判断保留具体理由，前置方案不伪造已执行检查', () => {
  const task = taskFor(bindModelPlan(answerDraft(), original))
  const draft = reviewDraft()
  draft.observations[0]!.passed = false
  assert.throws(() => bindModelReview(draft, task, 'current', false), /观察 o1 未通过/)
  draft.items[0] = { passed: false, reason: '正文没有实现功能要求' }
  const rejected = bindModelReview(draft, task, 'current', false)
  assert.equal(rejected.verdict, 'reject')
  assert.deepEqual(rejected.reasons, ['正文没有实现功能要求'])
  const proposal = bindModelReview({ ...reviewDraft(), observations: [] }, task, 'plan-current', true)
  assert.deepEqual(proposal.items[0]!.evidence, ['artifact:plan-current'])
  assert.deepEqual(proposal.observations, [])
})

test('观察缺失或伪造空正文不能生成可通过的完整证据', () => {
  const task = taskFor(bindModelPlan(answerDraft(), original))
  assert.throws(() => bindModelReview({ ...reviewDraft(), observations: [] }, task, 'current', false), /返回 2 项/)
  const draft = reviewDraft()
  draft.observations[0]!.output = ''
  assert.throws(() => bindModelReview(draft, task, 'current', false), /实际观察正文/)
})

test('完成回奏无需 remaining，未完成仅选择本项路径，宿主生成遗留标识', () => {
  const draft = { status: 'completed', findings: [{ kind: 'follow-up', text: '待真实浏览器验收', state: 'open' }] }
  assert.deepEqual(bindModelWork(draft, ['app.mjs'], 'attempt').remaining, [])
  assert.equal(bindModelWork(draft, ['app.mjs'], 'attempt').findings[0]!.id, 'f-attempt-1')
  assert.deepEqual(bindModelWork({ status: 'progress', remaining: [2] }, ['a', 'b'], 'attempt').remaining, ['b'])
  assert.throws(() => bindModelWork({ status: 'progress', remaining: [3] }, ['a', 'b'], 'attempt'), /范围 1～2/)
  assert.throws(() => bindModelWork({ status: 'progress' }, ['a'], 'attempt'), /至少一个/)
})

test('显式与旧计划仍严格校验，不自动绑定错误原文或版本', () => {
  const plan = bindModelPlan(answerDraft(), original)
  assert.throws(() => parsePlan({ ...plan, acceptance: { ...plan.acceptance, original: '污染正文' } }, { original }), /原文|原旨/)
  assert.throws(() => parsePlan({ ...plan, acceptance: undefined }, { original }), /合同/)
})

for (const replan of [false, true]) test(`新草案 XL${replan ? '前置封驳后重拟' : ''}走完所有节点，局部补正保留合法判断与原始回报`, async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'npc-model-contract-')))
  const cwd = join(home, 'repo')
  execFileSync('git', ['init', '--quiet', cwd])
  const store = new Store(join(home, 'state'))
  const task = store.intake({ source: 'model-contract', sessionId: 's', text: original, cwd, requestedGrade: 'XL' })
  const calls: RunInput[] = []
  let plans = 0, reviews = 0, approvals = 0, works = 0
  const pipeline = new Pipeline(store, { outputContract: modelContract, async run(input) {
    calls.push(input)
    input.onTerminated?.()
    let structured: unknown
    if (input.role === 'plan') {
      if (++plans === 1) structured = {
        ...answerDraft(), kind: 'change', scope: ['app.mjs', 'README.md'], factors: { files: 2, domains: 2, risk: 'none', parallel: false },
        proposal: fixtureProposal, budget: 2,
        criteria: [
          { text: '核心正确', requirements: [1], checks: [{ command: process.execPath, args: ['-e', "require('node:assert').equal(require('node:fs').readFileSync('app.mjs','utf8'),'正确')"] }], observations: [] },
          { text: '流程说明完整', requirements: [1], checks: [{ command: process.execPath, args: ['-e', "require('node:assert').equal(require('node:fs').readFileSync('README.md','utf8'),'正确')"] }], observations: [] },
        ],
        workItems: [
          { role: '工部尚书', scope: ['app.mjs'], criteria: [1], dependsOn: [], goal: '核心' },
          { role: '礼部尚书', scope: ['README.md'], criteria: [2], dependsOn: [1], goal: '说明' },
        ],
      }
      else if (plans === 2) {
        assert.equal(input.correctionOnly, true)
        assert.match(input.prompt, /遗漏需求编号：2/)
        structured = { kind: 'answer', budget: 99, criteria: [{ text: '污染合法字段' }, { requirements: [2] }] }
      } else {
        assert.match(input.prompt, /中书封驳裁变.*依据独立封驳主动纠错/)
        assert.equal(store.get(task.id).attempts.at(-1)!.planRevision, true)
        const fixed = store.get(task.id).plan!
        structured = { factors: fixed.factors, scope: fixed.scope, proposal: fixtureProposal, budget: fixed.budget,
          checks: fixed.checks.map(c => ({ command: c.command, args: c.args })),
          workItems: fixed.workItems!.map(w => ({
            role: w.role, scope: w.scope, goal: '补足组织说明并按原标准施工',
            criteria: w.criteria.map(id => fixed.criteria.findIndex(c => c.id === id) + 1),
            dependsOn: w.dependsOn.map(id => fixed.workItems!.findIndex(item => item.id === id) + 1),
          })) }
      }
    } else if (input.role === 'work') {
      if (!input.correctionOnly) {
        works++
        for (const path of input.scope) writeFileSync(join(input.cwd!, path), '正确')
      }
      const findings = [{ kind: 'follow-up', text: '验收后核对后续使用效果', state: works === 1 ? 'open' : 'resolved' }]
      structured = works === 1 && !input.correctionOnly ? { findings } : { status: 'completed', findings }
    } else {
      if (replan && input.role === 'gate' && input.version!.startsWith('plan-') && ++approvals === 1) structured = {
        intent: 'change', coversOriginal: true,
        items: [{ passed: false, reason: '方案须补足组织说明' }, { passed: true, reason: '流程方案有据' }],
        observations: [], limitations: [],
      }
      else if (input.role === 'review' && ++reviews === 1) structured = {
        intent: 'change', coversOriginal: true,
        items: [{ passed: true, reason: '独立核对核心与检查输出' }, { passed: true, reason: 42 }],
        observations: [], limitations: [],
      }
      else if (input.role === 'review' && input.correctionOnly) {
        assert.equal(input.executeCheck, undefined)
        structured = { intent: 'answer', items: [{ passed: false, reason: '污染合法判断' }, { passed: false, reason: '独立核对流程与检查输出' }] }
      } else structured = { intent: 'change', coversOriginal: true,
        items: [{ passed: true, reason: '独立核对核心及证据' }, { passed: true, reason: '独立核对流程及证据' }],
        observations: [], limitations: [] }
    }
    return { childId: input.attemptId, output: input.role === 'work' ? '【回奏】本项完成' : '实际判断', structured }
  } }, { allowedChecks: [] })
  try {
    await pipeline.run(task.id)
    const result = store.get(task.id)
    assert.equal(result.status, 'delivered', result.stopReason)
    assert.deepEqual(calls.map(c => c.role), replan
      ? ['plan', 'plan', 'gate', 'plan', 'gate', 'work', 'work', 'work', 'review', 'review', 'gate', 'audit']
      : ['plan', 'plan', 'gate', 'work', 'work', 'work', 'review', 'review', 'gate', 'audit'])
    assert.equal(result.plan!.kind, 'change')
    assert.equal(result.plan!.budget, 2)
    assert.equal(result.plan!.criteria[0]!.text, '核心正确')
    assert.deepEqual(result.plan!.criteria[1]!.requirementIds, ['r2'])
    assert.equal(result.reviews.find(r => r.role === 'review')!.items[0]!.passed, true)
    assert.equal(result.reviews.find(r => r.role === 'review')!.intent, 'change')
    assert.equal(result.checks.length, 2)
    assert.equal(result.artifacts.length, 2)
    assert.equal(works, 2)
    const workers = result.attempts.filter(a => a.role === 'work' && !a.correctionOnly)
    assert.equal((workers[0]!.structured as any).findings[0].id, (workers[1]!.structured as any).findings[0].id)
    assert.equal((workers[1]!.structured as any).findings[0].state, 'resolved')
    const reviewer = result.attempts.findLast(a => a.role === 'review')!
    assert.equal((reviewer.modelOutput as any).items[0].passed, false, '原始补正不能被宿主覆盖')
    assert.equal((reviewer.structured as any).items[0].passed, true, '宿主保留合法专业判断')
    assert.equal(reviewer.correctionFor, result.attempts.find(a => a.role === 'review')!.id)
  } finally { store.close(); rmSync(home, { recursive: true, force: true }) }
})

type ContractPipeline = { contractCall(task: Task, role: 'plan', prompt: string, signal: AbortSignal, cwd: undefined,
  validate: (result: RunResult) => Plan): Promise<Plan> }

test('已绑定模型计划恢复不重新调用，保留原草案与已合并补正', async () => {
  const home = mkdtempSync(join(tmpdir(), 'npc-model-recover-'))
  const store = new Store(home)
  let calls = 0
  const task = store.intake({ source: 'recovery-model', sessionId: 's', text: original })
  store.save({ ...task, status: 'running' }, 'fixture')
  const pipeline = new Pipeline(store, { outputContract: modelContract, async run(input) {
    calls++
    input.onTerminated?.()
    return { childId: input.attemptId, output: '方案', structured: answerDraft(), stopReason: 'completed' }
  } }, { allowedChecks: [] })
  const invoke = () => (pipeline as unknown as ContractPipeline).contractCall(store.get(task.id), 'plan', '立项',
    new AbortController().signal, undefined, result => parsePlan(result.structured, { original }))
  try {
    const first = await invoke()
    const second = await invoke()
    assert.deepEqual(second, first)
    assert.equal(calls, 1)
    assert.deepEqual(store.get(task.id).attempts[0]!.modelOutput, answerDraft())
  } finally { store.close(); rmSync(home, { recursive: true, force: true }) }
})

for (const exhausted of [false, true]) test(`补正调用确认失败后恢复${exhausted ? '不重置两次额度' : '保留已合法字段'}`, async () => {
  const home = mkdtempSync(join(tmpdir(), 'npc-model-correction-'))
  let store = new Store(home)
  let calls = 0
  const task = store.intake({ source: 'correction-model', sessionId: 's', text: original })
  store.save({ ...task, status: 'running' }, 'fixture')
  const runner = { outputContract: modelContract, async run(input: RunInput) {
    calls++
    input.onTerminated?.()
    if (calls === 2 || exhausted && calls === 3) throw new Error('已确认结束的模型调用失败')
    if (calls === 1) {
      const draft = answerDraft()
      draft.criteria[1]!.requirements = [1]
      return { childId: input.attemptId, output: '计划', structured: draft, stopReason: 'completed' }
    }
    assert.match(input.prompt, /格式补正.*延续已保存草案/)
    return { childId: input.attemptId, output: '补正', structured: {
      kind: 'change', scope: ['unwanted.txt'], criteria: [{ text: '污染合法字段' }, { requirements: [2] }],
    }, stopReason: 'completed' }
  } }
  const invoke = () => (new Pipeline(store, runner, { allowedChecks: [] }) as unknown as ContractPipeline)
    .contractCall(store.get(task.id), 'plan', '立项', new AbortController().signal, undefined,
      result => parsePlan(result.structured, { original }))
  try {
    await assert.rejects(invoke(), /模型调用失败/)
    store.close()
    store = new Store(home)
    if (exhausted) {
      await assert.rejects(invoke(), /模型调用失败/)
      await assert.rejects(invoke(), (error: any) => error.code === 'plan-contract-invalid' && /两次补正额度/.test(error.message))
    } else {
      const plan = await invoke()
      assert.equal(plan.kind, 'answer')
      assert.deepEqual(plan.scope, [])
      assert.equal(plan.criteria[0]!.text, '回答功能要求')
      assert.deepEqual(plan.criteria[1]!.requirementIds, ['r2'])
    }
    assert.equal(calls, 3)
  } finally { store.close(); rmSync(home, { recursive: true, force: true }) }
})
