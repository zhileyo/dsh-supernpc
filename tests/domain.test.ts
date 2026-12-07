import { test } from 'node:test'
import assert from 'node:assert/strict'
import { grade, initialGrade, parsePlan, validateReview, canDeliver, roleNames, officialNames, reviewCorrectionDetails } from '../src/domain.ts'

const acceptance = {
  original: '核对正文', criteriaVersion: 1,
  requirements: [{ id: 'r1', text: '核对正文', start: 0, end: 4 }],
}
const criterion = { id: 'ac1', text: '标题正确', requirementIds: ['r1'], checkIds: ['c1'], observationIds: [] }

test('下旨品级只提高修改门槛，自动默认与直答分流保持，风险更高时不降级', () => {
  const plan = parsePlan({ kind: 'change', factors: { files: 1, domains: 1, risk: 'none', parallel: false },
    scope: ['a.txt'], acceptance, criteria: [criterion], checks: [{ id: 'c1', command: 'node', args: [] }] })
  assert.equal(initialGrade(plan), 'S0')
  assert.equal(initialGrade(plan, 'M'), 'M')
  assert.equal(initialGrade({ ...plan, factors: { ...plan.factors, files: 4 } }, 'S0'), 'M')
  assert.equal(initialGrade({ ...plan, kind: 'answer', scope: [] }, 'XL'), 'S0')
  assert.throws(() => initialGrade(plan, 'bad' as any), /品级/)
})
test('合法带空格与中文的产物路径不作为说明文字拒绝', () => {
  const plan = parsePlan({
    kind: 'change', factors: { files: 1 }, scope: ['docs/使用 说明.md'],
    acceptance, criteria: [criterion],
    checks: [{ id: 'c1', command: 'node', args: ['check.ts'] }],
  })
  assert.deepEqual(plan.scope, ['docs/使用 说明.md'])
})

test('流程角色必须取自百官名册，直答由中书令承办', () => {
  for (const name of Object.values(roleNames)) assert.ok(officialNames.includes(name), `${name} 不在百官名册`)
  assert.equal(new Set(Object.values(roleNames)).size, 7)
  assert.equal(roleNames.answer, roleNames.plan)
  assert.equal(roleNames.answer, '中书令')
  assert.equal(roleNames.research, '翰林学士')
  assert.equal(roleNames.knowledge, '太史令')
})

test('按四因素高水位判级，未知不能降档', () => {
  assert.equal(grade({ files: 1, domains: 1, risk: 'none', parallel: false }), 'S0')
  assert.equal(grade({ files: 1, domains: 1, risk: 'production', parallel: false }), 'L')
  assert.equal(grade({ files: 2, domains: 1, risk: 'irreversible', parallel: false }), 'XL')
  assert.equal(grade({}), 'M')
})

test('计划必须包含稳定的分条验收、范围和允许的验证命令', () => {
  assert.throws(() => parsePlan({}), /计划/)
  assert.throws(() => parsePlan({
    kind: 'change', factors: {}, scope: ['../escape'],
    criteria: [{ id: 'ac1', text: '通过' }], checks: [],
  }), /范围/)
  const plan = parsePlan({
    kind: 'answer', factors: {}, scope: [],
    acceptance, criteria: [{ ...criterion, text: '回答原始问题', checkIds: [], observationIds: ['o1'] }],
    observations: [{ id: 'o1', text: '核对原旨' }], checks: [],
  })
  assert.equal(plan.criteria[0].id, 'ac1')
})

test('独立审查必须绑定当前版本、正文及每项证据', () => {
  const input = { role: 'review', version: 'v2', criteria: [{ id: 'ac1', text: '要求' }] }
  const valid = {
    verdict: 'pass', version: 'v2', body: '已读正文并核验',
    items: [{ id: 'ac1', passed: true, evidence: ['artifact:v2', 'check:c1'] }],
  }
  assert.equal(validateReview(valid, input).verdict, 'pass')
  assert.throws(() => validateReview({ ...valid, version: 'v1' }, input), /版本/)
  assert.throws(() => validateReview({ ...valid, body: '' }, input), /正文/)
  assert.throws(() => validateReview({ ...valid, items: [] }, input), /验收/)
  assert.throws(() => validateReview({ ...valid, items: [{ id: 'ac1', passed: true, evidence: [] }] }, input), /证据/)
  assert.throws(() => validateReview(valid, { ...input, role: 'work' }), /独立/)
})

test('御史只读 audit 可以结构化评审但不得冒充交付门', () => {
  const audit = validateReview({
    verdict: 'pass', version: 'v2', body: '审查制度及台账',
    items: [{ id: 'ac1', passed: true, evidence: ['artifact:v2'] }],
  }, { role: 'audit', version: 'v2', criteria: [{ id: 'ac1', text: '要求' }] })
  assert.equal(audit.role, 'audit')
  assert.equal(canDeliver({ checks: [{ exitCode: 0 }], reviews: [audit], report: '完成' }), false)
})

test('前置评审诊断同时指出版本和全部引用错误，论证不得混入引用', () => {
  const value = { version: 'artifact:plan-v2', items: [
    { id: 'ac1', passed: true, evidence: ['artifact:plan-v2 — ac1论证'] },
    { id: 'ac2', passed: true, evidence: ['contract:plan-v2 — ac2论证'] },
  ] }
  const before = structuredClone(value)
  const details = reviewCorrectionDetails(value, { version: 'plan-v2', proposal: true,
    criteria: [criterion, { ...criterion, id: 'ac2' }] })
  assert.match(details, /version：实际="artifact:plan-v2"；期望="plan-v2"/)
  assert.match(details, /items\[0\]\.evidence（ac1）：实际=\["artifact:plan-v2 — ac1论证"\]；期望=\["artifact:plan-v2"\]/)
  assert.match(details, /items\[1\]\.evidence（ac2）：实际=\["contract:plan-v2 — ac2论证"\]；期望=\["artifact:plan-v2"\]/)
  assert.match(details, /逐项论证按验收 id 写入 body/)
  assert.deepEqual(value, before, '诊断不得改写独立判断和原始回报')
})

test('成果评审诊断包含本项检查和观察，缺证据不代为补造', () => {
  const details = reviewCorrectionDetails({ version: 'v2', items: [{ id: 'ac1', passed: true, evidence: null }] },
    { version: 'v2', criteria: [{ ...criterion, observationIds: ['o1'] }] })
  assert.match(details, /实际=null；期望=\["artifact:v2","check:c1","observation:o1"\]/)
  assert.match(details, /不猜测或补造检查、观察结果/)
  for (const value of [null, {}, { items: [] }, { items: [null, { id: 'wrong' }] }]) {
    assert.match(reviewCorrectionDetails(value, { version: 'v2', criteria: [criterion] }), /items/)
  }
})

test('模型声称通过不能替代真实验证', () => {
  assert.equal(canDeliver({ checks: [{ exitCode: 1 }], reviews: [], report: '完成' }), false)
  assert.equal(canDeliver({ checks: [{ exitCode: 0 }], reviews: [], report: '完成' }), false)
})

test('计划范围只收路径，说明文字与空验证按情形给可行动指引', () => {
  const base = { kind: 'change', factors: {}, acceptance, criteria: [{ ...criterion, text: '通过' }] }
  const check = [{ id: 'c1', command: 'node', args: ['x.mjs'] }]
  assert.throws(() => parsePlan({ ...base, scope: ['新建 weather.html（内联 CSS/JS）'], checks: check }), /说明文字/)
  assert.throws(() => parsePlan({ ...base, scope: ['a.html'], checks: [] }), /不能留空/)
  assert.throws(() => parsePlan({ ...base, scope: [], checks: check }), /改动范围/)
  assert.throws(() => parsePlan({ ...base, scope: ['a.html'], checks: check, budget: 0 }), /编辑预算/)
  const plan = parsePlan({ ...base, scope: ['a.html'], checks: check, budget: 2 })
  assert.equal(plan.budget, 2)
  assert.deepEqual(plan.scope, ['a.html'])
})
