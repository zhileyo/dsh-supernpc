import { test } from 'node:test'
import assert from 'node:assert/strict'
import { canDeliver, grade, parsePlan, scopeRisk } from '../src/domain.ts'

function planInput() {
  return {
    kind: 'change' as const,
    factors: { files: 2, domains: 1, risk: 'none' as const, parallel: false },
    scope: ['a.txt', 'b.txt'],
    proposal: { changes: '分别修正标题并保留正文', verification: '执行标题和正文检查', done: '两项验收均通过' },
    acceptance: {
      original: '修正标题\n保留正文', criteriaVersion: 1,
      requirements: [
        { id: 'r1', text: '修正标题', start: 0, end: 4 },
        { id: 'r2', text: '保留正文', start: 5, end: 9 },
      ],
    },
    criteria: [
      { id: 'ac1', text: '标题正确', requirementIds: ['r1'], checkIds: ['c1'], observationIds: [] },
      { id: 'ac2', text: '正文完整', requirementIds: ['r2'], checkIds: ['c2'], observationIds: [] },
    ],
    checks: [
      { id: 'c1', command: 'node', args: ['title.ts'] },
      { id: 'c2', command: 'node', args: ['body.ts'] },
    ],
    observations: [],
  }
}

function delivery() {
  const p = planInput()
  return {
    report: '逐项交付', version: 'v2', original: p.acceptance.original, kind: p.kind,
    acceptance: p.acceptance, criteriaVersion: 1, criteria: p.criteria,
    checkSpecs: p.checks, observationSpecs: p.observations,
    required: ['review', 'gate'], workerId: 'worker',
    attempts: [{ id: 'rev', childId: 'reviewer' }, { id: 'gate', childId: 'gatekeeper' }],
    checks: p.checks.map(c => ({ ...c, exitCode: 0, version: 'v2', purpose: 'review' as const })),
    reviews: ['review', 'gate'].map(role => ({
      role, attemptId: role === 'review' ? 'rev' : 'gate', version: 'v2', criteriaVersion: 1,
      verdict: 'pass', intent: 'change', coversOriginal: true,
      items: p.criteria.map(c => ({ id: c.id, passed: true, evidence: ['artifact:v2', `check:${c.checkIds[0]}`] })),
    })),
  }
}

test('G05 正确的需求到 AC 到真实检查合同可以交付', () => {
  assert.equal(canDeliver(delivery()), true)
})

test('G05 所有 AC 引用同一无关成功检查不能交付', () => {
  const d = delivery()
  for (const r of d.reviews) r.items[1]!.evidence = ['artifact:v2', 'check:c1']
  assert.equal(canDeliver(d), false)
})

test('G05 缺少合同或版本不能用旧纯规则入口放行', () => {
  assert.equal(canDeliver({ checks: [{ exitCode: 0 }], reviews: [{ verdict: 'pass' }], report: '完成' }), false)
  const { acceptance: _contract, ...legacy } = delivery()
  assert.equal(canDeliver(legacy), false)
})

test('G05 原旨漏项、篡改原文、重复需求及虚假范围必须拒绝', () => {
  const p = planInput()
  assert.throws(() => parsePlan({ ...p, criteria: [p.criteria[0]] }), /需求|覆盖/)
  assert.throws(() => parsePlan({
    ...p, acceptance: { ...p.acceptance, requirements: [p.acceptance.requirements[0]] },
  }), /原旨|覆盖/)
  assert.throws(() => parsePlan(p, { original: '还要修改尾注' }), /原旨/)
  assert.throws(() => parsePlan({
    ...p, acceptance: { ...p.acceptance, requirements: [p.acceptance.requirements[0], p.acceptance.requirements[0]] },
  }), /需求|重复/)
  assert.throws(() => parsePlan({
    ...p, acceptance: { ...p.acceptance, requirements: [{ id: 'r1', text: '假的', start: 0, end: 9 }] },
  }), /需求|原旨/)
})

test('G05 合同必须保留，拒绝悬空、重复或缺失 AC 映射', () => {
  const p = planInput()
  assert.deepEqual(parsePlan(p, { original: p.acceptance.original }).acceptance, p.acceptance)
  for (const mapping of [
    { requirementIds: ['missing'] }, { checkIds: ['missing'] },
    { observationIds: ['missing'] }, { checkIds: ['c1', 'c1'] },
    { checkIds: [], observationIds: [] },
  ]) {
    assert.throws(() => parsePlan({ ...p, criteria: [{ ...p.criteria[0], ...mapping }, p.criteria[1]] }), /映射|验收/)
  }
})

test('G05 必须核对原旨、清单版本、完整命令和中断，不能只信 id 与 exitCode', () => {
  const d = delivery()
  assert.equal(canDeliver({ ...d, original: '另外的原旨' }), false)
  assert.equal(canDeliver({ ...d, criteriaVersion: 2 }), false)
  assert.equal(canDeliver({ ...d, checks: d.checks.map(c => ({ ...c, args: ['fake.ts'] })) }), false)
  assert.equal(canDeliver({ ...d, checks: d.checks.map(c => ({ ...c, interrupted: 'timeout' as const })) }), false)
  assert.equal(canDeliver({ ...d, reviews: d.reviews.map(r => ({ ...r, criteriaVersion: 0 })) }), false)
  assert.equal(canDeliver({ ...d, required: ['work'], reviews: [{ ...d.reviews[0]!, role: 'work' }] }), false)
  assert.equal(canDeliver({ ...d, required: ['gate'], reviews: [d.reviews[1]!] }), false)
})

test('G05 每个 AC 的全部指定检查都必须留证，不能选一个替代', () => {
  const d = delivery()
  d.criteria[0]!.checkIds.push('c2')
  assert.equal(canDeliver(d), false)
  for (const r of d.reviews) r.items[0]!.evidence.push('check:c2')
  assert.equal(canDeliver(d), true)
})

test('G05 直答以独立、当前版本的逐项观察验收，修改意图不能伪装直答', () => {
  const p = planInput()
  const observationSpecs = [{ id: 'o1', text: '核对完整正文' }]
  const d = {
    ...delivery(), kind: 'answer' as const, checks: [], checkSpecs: [], required: ['review'],
    observationSpecs,
    criteria: p.criteria.map(c => ({ ...c, checkIds: [], observationIds: ['o1'] })),
    observations: [{ id: 'o1', version: 'v2', attemptId: 'rev', passed: true, output: '逐字核对标题和正文' }],
    reviews: [{ ...delivery().reviews[0]!, intent: 'answer',
      items: p.criteria.map(c => ({ id: c.id, passed: true, evidence: ['artifact:v2', 'observation:o1'] })) }],
  }
  assert.equal(canDeliver(d), true)
  assert.equal(canDeliver({ ...d, observations: [] }), false)
  assert.equal(canDeliver({ ...d, observations: d.observations.map(o => ({ ...o, version: 'v1' })) }), false)
  assert.equal(canDeliver({ ...d, observations: d.observations.map(o => ({ ...o, attemptId: 'worker' })) }), false)
  assert.equal(canDeliver({ ...d, observations: d.observations.map(o => ({ ...o, output: '' })) }), false)
  assert.equal(canDeliver({ ...d, kind: 'change' }), false)
})

test('G06 risk 必须是枚举字符串，数组 none 与对象不能安全降级', () => {
  for (const risk of [['none'], { toString: () => 'none' }, null, true, 0, 'NONE', 'unknown']) {
    assert.throws(() => parsePlan({ ...planInput(), factors: { risk } }), /risk/)
    assert.equal(grade({ risk } as never), 'XL')
  }
})

test('G06 配置编辑推导环境风险，明确生产与不可逆风险不能被路径降级', () => {
  for (const path of ['package.json', 'package-lock.json', 'tsconfig.json', '.env', 'config/', 'Dockerfile',
    'vite.config.ts', '.yarnrc.yml', 'cordis.patch.yml']) {
    const p = parsePlan({ ...planInput(), scope: [path], factors: { files: 1, domains: 1, risk: 'none', parallel: false } })
    assert.equal(p.factors.risk, 'environment', path)
    assert.equal(grade(p.factors), 'M', path)
  }
  for (const path of ['.github/workflows/release.yml', 'infra/main.tf', 'deploy/production.yml', 'k8s/service.yaml',
    '.github/', '.env.production', 'scripts/deploy.ts', '.cnb.yml']) {
    const p = parsePlan({ ...planInput(), scope: [path] })
    assert.equal(p.factors.risk, 'environment', path)
    assert.equal(grade(p.factors), 'M', path)
  }
  const p = parsePlan({ ...planInput(), scope: ['package.json'], factors: { risk: 'irreversible' } })
  assert.equal(p.factors.risk, 'irreversible')
  assert.equal(parsePlan({ ...planInput(), factors: { risk: 'production' } }).factors.risk, 'production')
  assert.deepEqual(scopeRisk(['package.json']), [
    { path: 'package.json', risk: 'environment', reason: '依赖、构建或运行环境配置路径' },
  ])
})

test('G06 普通 XL 可达，三文件阈值一致，scope 文件数也是下限', () => {
  const f = { files: 1, domains: 1, risk: 'none' as const, parallel: false }
  for (const [files, expected] of [[1, 'S0'], [3, 'S1'], [4, 'M'], [10, 'M'], [11, 'L'], [30, 'L'], [31, 'XL']] as const) {
    assert.equal(grade({ ...f, files }), expected)
  }
  assert.equal(grade({ ...f, domains: 5 }), 'XL')
  assert.equal(grade({ ...f, files: -1 }), 'XL')
  assert.equal(grade({ ...f, parallel: 'false' } as never), 'XL')
  assert.equal(grade({}), 'M')
  assert.equal(grade(f, ['package.json']), 'M')
  const p = parsePlan({ ...planInput(), factors: f, scope: ['a.txt', 'b.txt', 'c.txt', 'd.txt'] })
  assert.equal(grade(p.factors), 'M')
  const files = Array.from({ length: 31 }, (_, i) => `src/f${i}.ts`)
  assert.equal(grade({ ...f, files: undefined }, files), 'XL')
  assert.equal(grade(parsePlan({ ...planInput(), factors: {}, scope: files }).factors), 'XL')
})

test('G06 研究来源必须为一到五个无凭据 HTTPS URL，问题不得为空', () => {
  const p = planInput()
  const research = { urls: ['https://example.com/docs'], question: '确认接口行为' }
  assert.deepEqual(parsePlan({ ...p, research }).research, research)
  for (const urls of [[], ['http://example.com'], ['https://user:secret@example.com'],
    ['not-a-url'], Array(6).fill('https://example.com'), ['https://example.com', 'https://example.com/'],
    [' https://example.com'], ['https:\\\\example.com'], [42]]) {
    assert.throws(() => parsePlan({ ...p, research: { ...research, urls } }), /研究|HTTPS/)
  }
  for (const question of ['', ' ', 1, null]) {
    assert.throws(() => parsePlan({ ...p, research: { ...research, question } }), /研究/)
  }
})

test('G06 环境 M 无前置批准门槛，L/XL 缺结构化方案仍停办', async () => {
  const { proposal: _proposal, ...p } = planInput()
  for (const scope of [['package.json'], ['deploy/live.yml']]) {
    assert.doesNotThrow(() => parsePlan({ ...p, scope }))
  }
  for (const files of [11, 31]) {
    assert.throws(() => parsePlan({ ...p, factors: { ...p.factors, files } }), /前置|方案/)
  }
  for (const proposal of [{ changes: '改标题', verification: '', done: '通过' }, '完成', {}]) {
    assert.throws(() => parsePlan({ ...p, proposal }), /方案/)
  }
  const { assertPlanProposal } = await import('../src/domain.ts')
  const low = parsePlan(p)
  assert.doesNotThrow(() => assertPlanProposal(low))
  assert.throws(() => assertPlanProposal(low, 'L'), /前置|方案/)
  const environment = parsePlan({ ...planInput(), scope: ['package.json'] })
  assert.doesNotThrow(() => assertPlanProposal(environment))
})
