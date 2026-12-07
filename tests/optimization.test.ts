import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { Pipeline, type RunInput, type RunResult } from '../src/pipeline.ts'
import { Store } from '../src/store.ts'
import { parsePlan } from '../src/domain.ts'
import { canDeliver } from '../src/domain.ts'
import { fixtureContract } from './fixture-contract.ts'
import type { NegativeEvidence } from '../src/governance.ts'

function fixture(run: (input: RunInput, count: number) => Promise<RunResult>) {
  const dir = mkdtempSync(join(tmpdir(), 'onenpc-optimization-'))
  const cwd = join(dir, 'work')
  mkdirSync(cwd)
  execFileSync('git', ['init', '--quiet', cwd])
  const store = new Store(join(dir, 'data'))
  const calls: RunInput[] = []
  const allowedChecks = [{ command: process.execPath, args: ['-e', "require('node:assert').equal(require('node:fs').readFileSync('result.txt','utf8'),'正确')"] }]
  const revisedCheck = { id: 'c1', command: process.execPath,
    args: ['-e', "const fs=require('node:fs'),assert=require('node:assert/strict');assert.equal(fs.readFileSync('result.txt','utf8'),'正确');assert.equal(fs.statSync('result.txt').isFile(),true)"] }
  const task = store.intake({ source: 'optimization', sessionId: 'source', text: '修改 result.txt 为正确', cwd })
  const pipeline = new Pipeline(store, { async run(input) {
    calls.push(input)
    if (input.role === 'plan') return { childId: input.attemptId, output: '立项', structured: fixtureContract(input, {
      kind: 'change', factors: { files: 1, domains: 1, risk: 'none', parallel: false },
      scope: ['result.txt'], criteria: [{ id: 'ac1', text: 'result.txt 内容为正确' }],
      checks: [{ id: 'c1', ...allowedChecks[0] }],
    }) }
    return run(input, calls.filter(c => c.role === input.role).length)
  } }, { allowedChecks: [...allowedChecks, revisedCheck] })
  return { cwd, store, task, pipeline, calls, revisedCheck, cleanup() { store.close(); rmSync(dir, { recursive: true }) } }
}

function pass(input: RunInput): RunResult {
  return { childId: input.attemptId, output: '独立核验', structured: {
    intent: 'change', coversOriginal: true, criteriaVersion: Number(/- 验收版本：(\d+)/.exec(input.prompt)?.[1] ?? 1),
    version: input.version, verdict: 'pass', body: '正文与实际验证均满足',
    items: [{ id: 'ac1', passed: true, evidence: [`artifact:${input.version}`, 'check:c1'] }], reasons: [],
  } }
}

test('测试合同保留多行原旨及 UTF16 范围，命令与观察映射均显式', () => {
  const original = '核对\u{1f600}正文\n并保留第二行'
  const plan = fixtureContract({ prompt: `- 目标：${original}\n- 工作目录：无` }, {
    kind: 'answer', factors: {}, scope: [], checks: [], criteria: [{ id: 'ac1', text: '完整回答两行原旨' }],
    observations: [{ id: 'o1', text: '独立逐字核对回答覆盖两行要求' }],
  })
  assert.deepEqual(plan.acceptance, { original, criteriaVersion: 1,
    requirements: [{ id: 'req1', text: original, start: 0, end: original.length }] })
  assert.deepEqual(plan.criteria[0], { id: 'ac1', text: '完整回答两行原旨',
    requirementIds: ['req1'], checkIds: [], observationIds: ['o1'] })
  assert.throws(() => parsePlan({ ...plan, acceptance: { ...plan.acceptance, original: '另一原旨' } }, { original }))
  assert.throws(() => parsePlan({ ...plan, criteria: [{ id: 'ac1', text: '缺显式映射' }] }, { original }))
})

test('品级因子不能接受负数、非整数文件数或字符串并行值', () => {
  const base = fixtureContract('回答问题', { kind: 'answer', factors: {}, scope: [],
    criteria: [{ id: 'ac1', text: '回答问题' }], checks: [], observations: [{ id: 'o1', text: '独立确认回答覆盖问题' }] })
  for (const factors of [{ files: -1 }, { files: 1.5 }, { domains: -1 }, { parallel: 'false' }]) {
    assert.throws(() => parsePlan({ ...base, factors }), /判级|因素|因子/)
  }
})

test('施工和验证已完成，刑部临时不可用后续办仅重试评审', async () => {
  const f = fixture(async (input, count) => {
    if (input.role === 'work') {
      writeFileSync(join(input.cwd!, 'result.txt'), '正确')
      return { childId: input.attemptId, output: '【回奏】状态：完成；遗留：无' }
    }
    if (count === 1) throw new Error('刑部模型临时不可用')
    return pass(input)
  })
  try {
    await f.pipeline.run(f.task.id)
    assert.equal(f.store.get(f.task.id).status, 'stopped')
    const version = f.store.get(f.task.id).artifacts.at(-1)!.id
    await f.pipeline.resume(f.task.id)
    const delivered = f.store.get(f.task.id)
    assert.equal(delivered.status, 'delivered')
    assert.deepEqual(f.calls.map(c => c.role), ['plan', 'work', 'review', 'review'])
    assert.equal(delivered.artifacts.at(-1)!.id, version)
    assert.equal(delivered.checks.length, 1)
    assert.equal(delivered.checks.filter(c => c.purpose === 'review').length, 1)
    assert.notEqual(delivered.checks[0]!.isolation?.cwd, delivered.workspace!.cwd)
  } finally { f.cleanup() }
})

test('施工失败后的实际文件仍留存可归因现场，续办不把自家成果误当用户脏仓', async () => {
  const f = fixture(async (input, count) => {
    if (input.role !== 'work') return pass(input)
    writeFileSync(join(input.cwd!, 'result.txt'), count === 1 ? '未完成' : '正确')
    if (count === 1) throw new Error('模型写入后失败')
    return { childId: input.attemptId, output: '【回奏】状态：完成；遗留：无' }
  })
  try {
    await f.pipeline.run(f.task.id)
    const failed = f.store.get(f.task.id)
    assert.equal(failed.status, 'stopped')
    assert.equal(readFileSync(join(failed.workspace!.cwd, 'result.txt'), 'utf8'), '未完成')
    await f.pipeline.resume(f.task.id)
    assert.equal(f.store.get(f.task.id).status, 'delivered')
    assert.equal(f.calls.filter(c => c.role === 'work').length, 2)
  } finally { f.cleanup() }
})

test('执行方报告有遗留时，交旨回奏不得无条件改写成遗留无', async () => {
  const f = fixture(async input => {
    if (input.role !== 'work') return pass(input)
    writeFileSync(join(input.cwd!, 'result.txt'), '正确')
    return { childId: input.attemptId, output: '【回奏】\n- 状态：完成\n- 遗留：需用户补充生产环境验证，不在本单授权范围' }
  })
  try {
    await f.pipeline.run(f.task.id)
    const task = f.store.get(f.task.id)
    assert.equal(task.status, 'delivered')
    assert.match(task.delivery!.report, /需用户补充生产环境验证/)
    assert.doesNotMatch(task.delivery!.report, /- 遗留：无(?:\n|$)/)
  } finally { f.cleanup() }
})

test('正常四轮按预算补做，不消耗封驳次数，最后统一验收', async () => {
  const f = fixture(async input => pass(input))
  const files = ['result.txt', 'b.txt', 'c.txt', 'd.txt']
  let count = 0
  const pipeline = new Pipeline(f.store, { async run(input) {
    if (input.role === 'plan') return { childId: input.attemptId, output: '计划', structured: fixtureContract(input, {
      kind: 'change', factors: { files: 4, domains: 1, risk: 'none', parallel: false }, scope: files,
      criteria: [{ id: 'ac1', text: '四个文件均正确' }], budget: 1,
      checks: [{ id: 'c1', command: process.execPath, args: ['-e', "for(const p of ['result.txt','b.txt','c.txt','d.txt']) require('node:assert').equal(require('node:fs').readFileSync(p,'utf8'),'正确')"] }],
    }) }
    if (input.role !== 'work') return pass(input)
    writeFileSync(join(input.cwd!, files[count++]!), '正确')
    return { childId: input.attemptId, output: '【施工方案】逐轮补做【回奏】遗留：无', structured: {
      status: count < 4 ? 'progress' : 'completed', remaining: files.slice(count),
    } }
  } }, { allowedChecks: [{ command: process.execPath, args: ['-e', "for(const p of ['result.txt','b.txt','c.txt','d.txt']) require('node:assert').equal(require('node:fs').readFileSync(p,'utf8'),'正确')"] }] })
  try {
    await pipeline.run(f.task.id)
    const task = f.store.get(f.task.id)
    assert.equal(task.status, 'delivered')
    assert.equal(task.round, 4)
    assert.equal(task.rejections, 0)
    assert.equal(task.checks.length, 1)
    assert.equal(task.checks.filter(c => c.purpose === 'review').length, 1)
    assert.equal(task.proposals.length, 4)
    assert.ok(task.proposals.every(p => p.version && p.attemptId))
    assert.deepEqual(task.attempts.map(a => a.role), ['plan', 'work', 'work', 'work', 'work', 'review'])
  } finally { f.cleanup() }
})

test('交付证据门自身拒绝缺门下、错误版本和缺逐条引用', () => {
  const plan = fixtureContract('结果正确', { kind: 'change', factors: { files: 1, domains: 1, risk: 'none', parallel: false },
    scope: ['result.txt'], criteria: [{ id: 'ac1', text: '正确' }],
    checks: [{ id: 'c1', command: process.execPath, args: ['-e', 'process.exit(0)'] }] })
  const base = { checks: [{ ...plan.checks[0]!, exitCode: 0, version: 'v', purpose: 'review' as const }],
    reviews: [{ role: 'review', attemptId: 'r', version: 'v', verdict: 'pass', criteriaVersion: 1, intent: 'change', coversOriginal: true,
    items: [{ id: 'ac1', passed: true, evidence: ['artifact:v', 'check:c1'] }] }], report: '回奏',
    version: 'v', required: ['review', 'gate'], criteria: plan.criteria,
    original: '结果正确', kind: 'change' as const, acceptance: plan.acceptance, criteriaVersion: 1,
    checkSpecs: plan.checks, observationSpecs: plan.observations,
    attempts: [{ id: 'r', childId: 'reviewer' }], workerId: 'worker',
  }
  assert.equal(canDeliver({ ...base, required: ['review'] }), true, '坏例必须基于完整且可通过的合同')
  assert.equal(canDeliver(base), false)
  assert.equal(canDeliver({ ...base, required: ['review'], reviews: [{ ...base.reviews[0]!, version: 'old' }] }), false)
  assert.equal(canDeliver({ ...base, required: ['review'], reviews: [{ ...base.reviews[0]!, items: [] }] }), false)
})

test('直答不能仅凭非空正文交旨，独立核意图不通过时停办', async () => {
  const f = fixture(async input => pass(input))
  const pipeline = new Pipeline(f.store, { async run(input) {
    if (input.role === 'plan') return { childId: input.attemptId, output: '计划', structured: fixtureContract(input, {
      kind: 'answer', factors: {}, scope: [], checks: [], criteria: [{ id: 'ac1', text: '完成修改' }],
      observations: [{ id: 'o1', text: '独立核对原旨要求实际修改，建议不能代替产物' }],
    }) }
    if (input.role === 'answer') return { childId: input.attemptId, output: '应该这样修改，已完成' }
    return { ...pass(input), structured: { version: input.version, criteriaVersion: 1, verdict: 'reject', body: '原旨要求修改文件，不能用建议代替',
      observations: [{ id: 'o1', passed: false, output: '未修改文件，仅给建议' }],
      items: [{ id: 'ac1', passed: false, evidence: [`artifact:${input.version}`, 'observation:o1'] }],
      reasons: ['类型误判'], intent: 'change', coversOriginal: false } }
  } }, { allowedChecks: [] })
  try {
    await pipeline.run(f.task.id)
    assert.equal(f.store.get(f.task.id).status, 'stopped')
    assert.equal(f.store.get(f.task.id).delivery, undefined)
    assert.equal(f.store.get(f.task.id).attempts.at(-1)!.role, 'review')
  } finally { f.cleanup() }
})

test('授权执行测试脚本不代表允许施工方改写该验证载体', async () => {
  const f = fixture(async input => pass(input))
  const args = ['verify.cjs']
  const pipeline = new Pipeline(f.store, { async run(input) {
    if (input.role === 'plan') return { childId: input.attemptId, output: '计划', structured: fixtureContract(input, {
      kind: 'change', factors: { files: 2, domains: 1, risk: 'none', parallel: false }, scope: ['result.txt', 'verify.cjs'],
      criteria: [{ id: 'ac1', text: '结果正确' }], checks: [{ id: 'c1', command: process.execPath, args }],
    }) }
    if (input.role !== 'work') return pass(input)
    writeFileSync(join(input.cwd!, 'result.txt'), '错误')
    writeFileSync(join(input.cwd!, 'verify.cjs'), '')
    return { childId: input.attemptId, output: '施工完成' }
  } }, { allowedChecks: [{ command: process.execPath, args }] })
  try {
    await pipeline.run(f.task.id)
    assert.equal(f.store.get(f.task.id).status, 'stopped')
    assert.match(f.store.get(f.task.id).stopReason!, /验证载体/)
    assert.equal(f.store.get(f.task.id).checks.length, 0)
  } finally { f.cleanup() }
})

test('预算越界不能借下一轮零净改动洗成合规成果', async () => {
  const f = fixture(async input => pass(input))
  const allowed = [{ command: process.execPath, args: ['-e', 'process.exit(0)'] }]
  const pipeline = new Pipeline(f.store, { async run(input) {
    if (input.role === 'plan') return { childId: input.attemptId, output: '计划', structured: fixtureContract(input, {
      kind: 'change', factors: { files: 2, domains: 1, risk: 'none', parallel: false }, scope: ['result.txt', 'b.txt'], budget: 1,
      criteria: [{ id: 'ac1', text: '正确' }], checks: [{ id: 'c1', ...allowed[0] }],
    }) }
    if (input.role !== 'work') return pass(input)
    writeFileSync(join(input.cwd!, 'result.txt'), '正确')
    writeFileSync(join(input.cwd!, 'b.txt'), '正确')
    return { childId: input.attemptId, output: '完成' }
  } }, { allowedChecks: allowed })
  try {
    await pipeline.run(f.task.id)
    assert.equal(f.store.get(f.task.id).status, 'stopped')
    assert.equal(f.store.get(f.task.id).rejections, 3, f.store.get(f.task.id).stopReason)
    assert.equal(f.store.get(f.task.id).checks.length, 0)
  } finally { f.cleanup() }
})

test('断路后只有明确新方案裁变可续办，总调用与旧封驳不清零', async () => {
  const f = fixture(async (input, count) => {
    if (input.role === 'work') {
      writeFileSync(join(input.cwd!, 'result.txt'), '正确')
      return { childId: input.attemptId, output: '施工完成' }
    }
    const result = pass(input)
    if (count <= 3) result.structured = { ...(result.structured as object), verdict: 'reject',
      items: [{ id: 'ac1', passed: false, evidence: [`artifact:${input.version}`, 'check:c1'] }], reasons: ['需要换方案'] }
    return result
  })
  try {
    await f.pipeline.run(f.task.id)
    const stopped = f.store.get(f.task.id)
    assert.equal(stopped.rejections, 3)
    assert.throws(() => f.pipeline.resume(stopped.id), /断路/)
    assert.throws(() => f.pipeline.revise(stopped.id, stopped.plan, '原样重置'), /新方案/)
    const next = { ...stopped.plan!, budget: 1, checks: [f.revisedCheck] }
    assert.throws(() => f.pipeline.revise(stopped.id, next, '无逐项解决依据不得裁变'), /负证据/)
    const evidence = stopped.negative.map(n => {
      const negative = n as NegativeEvidence
      assert.ok(negative.fingerprint && negative.bodyHash, '必须引用流水线实际存档的负证据')
      return { fingerprint: negative.fingerprint, bodyHash: negative.bodyHash,
        resolution: '用授权的替代验证器同时核对正文及常规文件类型，明确解决需换方案的封驳' }
    })
    await f.pipeline.revise(stopped.id, next,
      '用户裁定更换验证方案，额外验证成果为常规文件，按一文件预算办理', evidence)
    const delivered = f.store.get(stopped.id)
    assert.equal(delivered.status, 'delivered')
    assert.equal(delivered.rejections, 3)
    assert.ok(delivered.calls > stopped.calls)
    assert.equal(delivered.negative.length, 3)
  } finally { f.cleanup() }
})

test('旧 verify 阶段已有同版刑部验证，恢复只消费证据，不重复执行命令', async () => {
  const f = fixture(async input => {
    if (input.role !== 'work') return pass(input)
    writeFileSync(join(input.cwd!, 'result.txt'), '正确')
    return { childId: input.attemptId, output: '完成' }
  })
  try {
    await f.pipeline.run(f.task.id)
    const task = f.store.get(f.task.id)
    f.store.save({ ...task, phase: 'verify', status: 'stopped', delivery: undefined, reviews: [] }, 'fixture-verified')
    await f.pipeline.resume(task.id)
    assert.equal(f.store.get(task.id).status, 'delivered')
    assert.equal(f.store.get(task.id).checks.length, 1)
    assert.deepEqual(f.store.get(task.id).checks, task.checks)
  } finally { f.cleanup() }
})

test('旧 verify 阶段仅有系统验证时，恢复直接进入刑部且不重复施工', async () => {
  const f = fixture(async input => {
    if (input.role !== 'work') return pass(input)
    writeFileSync(join(input.cwd!, 'result.txt'), '正确')
    return { childId: input.attemptId, output: '完成' }
  })
  try {
    await f.pipeline.run(f.task.id)
    const task = f.store.get(f.task.id)
    const legacyChecks = task.checks.map(({ purpose: _purpose, ...c }) => c)
    f.store.save({ ...task, phase: 'verify', status: 'stopped', delivery: undefined,
      checks: legacyChecks, reviews: [], attempts: task.attempts.map(a => ({ ...a, consumed: true })),
    }, 'fixture-legacy-system-verified')
    await f.pipeline.resume(task.id)
    const result = f.store.get(task.id)
    assert.equal(result.status, 'delivered', result.stopReason)
    assert.equal(f.calls.filter(c => c.role === 'work').length, 1)
    assert.equal(result.checks.filter(c => c.purpose === 'review').length, 1)
    assert.deepEqual(result.checks.filter(c => c.purpose !== 'review'), legacyChecks)
    assert.equal(f.store.events(task.id).some(e => e.kind === 'verified'), false)
  } finally { f.cleanup() }
})

test('修改类原旨覆盖失败标记不能被局部 pass 忽略', async () => {
  const f = fixture(async input => {
    if (input.role === 'work') {
      writeFileSync(join(input.cwd!, 'result.txt'), '正确')
      return { childId: input.attemptId, output: '完成' }
    }
    return { ...pass(input), structured: { ...(pass(input).structured as object), coversOriginal: false } }
  })
  try {
    await f.pipeline.run(f.task.id)
    assert.equal(f.store.get(f.task.id).status, 'stopped')
    assert.equal(f.store.get(f.task.id).delivery, undefined)
  } finally { f.cleanup() }
})

test('直答独立核验已落账，恰好三次调用也能续办收口', async () => {
  const f = fixture(async input => pass(input))
  let calls = 0
  const pipeline = new Pipeline(f.store, { async run(input) {
    calls++
    if (input.role === 'plan') return { childId: input.attemptId, output: '计划', structured: fixtureContract(input, {
      kind: 'answer', factors: {}, scope: [], checks: [], criteria: [{ id: 'ac1', text: '回答二' }],
      observations: [{ id: 'o1', text: '独立确认回答正文为二且覆盖原始问题' }],
    }) }
    if (input.role === 'answer') return { childId: input.attemptId, output: '二' }
    return { childId: input.attemptId, output: '完整', structured: {
      version: input.version, intent: 'answer', coversOriginal: true, criteriaVersion: 1, verdict: 'pass', body: '完整',
      observations: [{ id: 'o1', passed: true, output: '回答正文为二，满足该条观察' }],
      items: [{ id: 'ac1', passed: true, evidence: [`artifact:${input.version}`, 'observation:o1'] }], reasons: [],
    } }
  } }, { allowedChecks: [], maxCalls: 3 })
  try {
    await pipeline.run(f.task.id)
    const task = f.store.get(f.task.id)
    assert.equal(task.status, 'delivered')
    f.store.save({ ...task, status: 'stopped', phase: 'review', delivery: undefined }, 'fixture-answer-reviewed')
    await pipeline.resume(task.id)
    assert.equal(f.store.get(task.id).status, 'delivered')
    assert.equal(calls, 3)
  } finally { f.cleanup() }
})

test('有归因要求的执行器不能用未登记外部改动作为失败续办基线', async () => {
  const f = fixture(async input => pass(input))
  let count = 0
  const pipeline = new Pipeline(f.store, { writeEvidence: true, async run(input) {
    if (input.role === 'plan') return f.calls.length ? pass(input) : { childId: input.attemptId, output: '计划', structured: fixtureContract(input, {
      kind: 'change', factors: { files: 1, domains: 1, risk: 'none', parallel: false }, scope: ['result.txt'],
      criteria: [{ id: 'ac1', text: '正确' }], checks: [{ id: 'c1', command: process.execPath, args: ['-e', 'process.exit(0)'] }],
    }) }
    if (input.role !== 'work') return pass(input)
    count++
    writeFileSync(join(input.cwd!, 'result.txt'), '外部写入')
    throw new Error('模型失败')
  } }, { allowedChecks: [{ command: process.execPath, args: ['-e', 'process.exit(0)'] }] })
  try {
    await pipeline.run(f.task.id)
    await pipeline.resume(f.task.id)
    assert.equal(count, 1)
    assert.equal(f.store.get(f.task.id).status, 'stopped')
    assert.match(f.store.get(f.task.id).stopReason!, /归因/)
  } finally { f.cleanup() }
})

test('旧版 pass 补原旨覆盖核验后使用最新结论，保留旧记录仍可交旨', async () => {
  const f = fixture(async input => {
    if (input.role !== 'work') return pass(input)
    writeFileSync(join(input.cwd!, 'result.txt'), '正确')
    return { childId: input.attemptId, output: '完成' }
  })
  try {
    await f.pipeline.run(f.task.id)
    const task = f.store.get(f.task.id)
    f.store.save({ ...task, status: 'stopped', phase: 'review', delivery: undefined,
      reviews: task.reviews.map(r => ({ ...r, intent: undefined, coversOriginal: undefined })),
    }, 'fixture-legacy-review')
    await f.pipeline.resume(task.id)
    assert.equal(f.store.get(task.id).status, 'delivered')
    assert.equal(f.store.get(task.id).reviews.length, 2)
  } finally { f.cleanup() }
})

test('真实归因要求不能把旧版无 journal 现场直接拿去评审交付', async () => {
  const f = fixture(async input => {
    if (input.role !== 'work') return pass(input)
    writeFileSync(join(input.cwd!, 'result.txt'), '正确')
    return { childId: input.attemptId, output: '完成' }
  })
  try {
    await f.pipeline.run(f.task.id)
    const task = f.store.get(f.task.id)
    f.store.save({ ...task, status: 'stopped', phase: 'review', delivery: undefined, workspaceAttributed: undefined }, 'fixture-legacy-attribution')
    const strict = new Pipeline(f.store, { writeEvidence: true, async run(input) { return pass(input) } }, { allowedChecks: task.plan!.checks })
    await strict.resume(task.id)
    assert.equal(f.store.get(task.id).status, 'stopped')
    assert.equal(f.store.get(task.id).delivery, undefined)
    assert.match(f.store.get(task.id).stopReason!, /归因/)
  } finally { f.cleanup() }
})
