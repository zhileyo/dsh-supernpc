import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, symlinkSync, realpathSync, existsSync, statSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { Pipeline, type RunInput } from '../src/pipeline.ts'
import { Store } from '../src/store.ts'
import { assertWorkResult, bindPlanPositions, planCorrectionDetails } from '../src/flow-policy.ts'
import { parsePlan } from '../src/domain.ts'
import { inspectProject } from '../src/project-inspection.ts'
import { fixtureContract, fixtureProposal } from './fixture-contract.ts'
import { capabilityProfile } from '../src/capabilities.ts'
import { modelCalls } from '../src/governance.ts'
import { projectTask } from '../src/view.ts'
import { ExecutionTimeoutError } from '../src/execution-timeout.ts'

function fixture(options: { path?: string; brokenPlan?: boolean; brokenReview?: boolean; missingArtifact?: boolean; timeout?: boolean; attributed?: boolean; missingTail?: 'once' | 'always'; copiedOriginal?: boolean; subprocess?: 'once' | 'always' } = {}) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'npc-alignment-')))
  const cwd = join(home, 'repo')
  execFileSync('git', ['init', '--quiet', cwd])
  const path = options.path ?? 'result.txt'
  const store = new Store(join(home, 'state'))
  const task = store.intake({ source: 'alignment', sessionId: 'source', cwd,
    text: options.missingTail ? '写入正确正文；保留自测和独立验收，完成交旨' : '写入正确正文' })
  const calls: RunInput[] = []
  let plans = 0, reviews = 0, works = 0
  const check = { id: 'check', command: process.execPath,
    args: ['-e', `require('node:assert').equal(require('node:fs').readFileSync(${JSON.stringify(path)},'utf8'),'正确')`] }
  const pipeline = new Pipeline(store, {
    writeEvidence: options.attributed,
    async run(input) {
      calls.push(input)
      input.onTerminated?.()
      const childId = input.attemptId
      if (input.role === 'plan') {
        plans++
        if (options.timeout && plans === 1) throw new ExecutionTimeoutError('idle')
        const plan = fixtureContract(input, { kind: 'change',
          factors: { files: 4, domains: 1, risk: 'none', parallel: false },
          scope: [path], checks: [check], criteria: [{ id: 'a', text: '正文正确' }] })
        if (options.brokenPlan && plans === 1) plan.criteria[0]!.checkIds = ['missing']
        if (options.copiedOriginal) plan.acceptance!.original = '模型复制的截断正文'
        if (options.subprocess && (plans === 1 || options.subprocess === 'always')) {
          plan.checks = [{ ...check, args: ['-e', "require('node:child_process').execFileSync(process.execPath,['cli.mjs'])"] }]
        }
        if (options.missingTail && (plans === 1 || options.missingTail === 'always')) {
          plan.acceptance!.original = '写入正确正文'
          plan.acceptance!.requirements = [{ id: 'req1', text: '写入正确正文', start: 0, end: 6 }]
        }
        return { childId, output: '计划', structured: plan }
      }
      if (input.role === 'work') {
        works++
        mkdirSync(join(input.cwd!, path, '..'), { recursive: true })
        const target = join(input.cwd!, path)
        const beforeContent = existsSync(target) ? readFileSync(target, 'utf8') : null
        const beforeMode = existsSync(target) ? statSync(target).mode & 0o777 : undefined
        writeFileSync(join(input.cwd!, path), '正确')
        if (options.attributed) {
          const current = store.get(input.taskId)
          store.save({ ...current, writes: [...current.writes ?? [], {
            id: randomUUID(), attemptId: input.attemptId, path, state: 'written', at: new Date().toISOString(),
            beforeContent, beforeMode, beforeHash: beforeContent === null ? null : createHash('sha256').update(beforeContent).digest('hex'),
            afterHash: createHash('sha256').update('正确').digest('hex'), afterMode: statSync(target).mode & 0o777,
          }] }, 'fixture-write')
        }
        if (input.executeCheck) {
          const results = await input.executeCheck(check, input.signal)
          assert.equal(results[0]!.exitCode, 0)
        }
        return { childId, output: '【回奏】完成' }
      }
      reviews++
      if (input.prompt.includes('【格式补正】') && input.requestReviewVerification) {
        await assert.rejects(input.requestReviewVerification('check', input.signal, '再次确认'), /格式补正/)
        const recorded = await input.requestReviewVerification('check', input.signal)
        assert.equal(recorded.source, 'recorded')
      }
      return { childId, output: '独立核验', structured: {
        version: options.brokenReview && reviews === 1 ? 'old' : input.version,
        verdict: 'pass', body: '独立读取实际正文及检查结果', intent: 'change', coversOriginal: true,
        items: [{ id: 'a', passed: true, evidence: options.missingArtifact ? ['check:check'] : [`artifact:${input.version}`, 'check:check'] }], reasons: [],
      } }
    },
  }, { allowedChecks: [] })
  return { task, store, pipeline, calls, get works() { return works }, cwd,
    close() { store.close(); rmSync(home, { recursive: true, force: true }) } }
}

test('立项、评审格式补正自动闭环，原旨与验收不变且不重复施工', async () => {
  const f = fixture({ brokenPlan: true, brokenReview: true })
  try {
    await f.pipeline.run(f.task.id)
    const task = f.store.get(f.task.id)
    assert.equal(task.status, 'delivered', task.stopReason)
    assert.equal(task.text, f.task.text)
    assert.equal(task.rejections, 0)
    assert.equal(f.works, 1)
    assert.deepEqual(f.calls.map(c => c.role), ['plan', 'plan', 'work', 'review', 'review'])
    assert.ok(f.calls[0]!.inspect && f.calls[0]!.cwd)
    assert.ok(f.calls[1]!.prompt.includes('格式补正'))
    assert.ok(task.attempts.find(a => a.role === 'work')!.selfChecks?.length)
    assert.equal(task.checks.filter(c => c.purpose === 'review').length, 1)
  } finally { f.close() }
})

test('仅漏成果引用由规则补齐，不增加模型调用或独立检查', async () => {
  const f = fixture({ missingArtifact: true })
  try {
    await f.pipeline.run(f.task.id)
    const task = f.store.get(f.task.id)
    assert.equal(task.status, 'delivered', task.stopReason)
    assert.deepEqual(f.calls.map(c => c.role), ['plan', 'work', 'review'])
    assert.equal(task.checks.filter(c => c.purpose === 'review').length, 1)
    assert.deepEqual(task.reviews.at(-1)!.items[0]!.evidence, [`artifact:${task.artifacts.at(-1)!.id}`, 'check:check'])
  } finally { f.close() }
})

test('模型复制原旨出错时系统绑定完整正文，完整需求映射仍正常交付', async () => {
  const f = fixture({ copiedOriginal: true })
  try {
    await f.pipeline.run(f.task.id)
    const task = f.store.get(f.task.id)
    assert.equal(task.status, 'delivered', task.stopReason)
    assert.equal(task.plan!.acceptance!.original, f.task.text)
    assert.deepEqual(f.calls.map(c => c.role), ['plan', 'work', 'review'])
  } finally { f.close() }
})

test('立项遗漏尾部流程要求会收到精确缺口，补全后自动交付', async () => {
  const f = fixture({ missingTail: 'once' })
  try {
    await f.pipeline.run(f.task.id)
    const task = f.store.get(f.task.id)
    assert.equal(task.status, 'delivered', task.stopReason)
    assert.match(f.calls[1]!.prompt, /未覆盖原文 \[6,.*保留自测和独立验收，完成交旨/)
    assert.equal(task.plan!.acceptance!.original, f.task.text)
    assert.equal(task.rejections, 0)
    assert.deepEqual(f.calls.map(c => c.role), ['plan', 'plan', 'work', 'review'])
  } finally { f.close() }
})

test('立项两次补正仍遗漏需求准确停办，不误报执行未知、不开始施工', async () => {
  const f = fixture({ missingTail: 'always' })
  try {
    await f.pipeline.run(f.task.id)
    const task = f.store.get(f.task.id)
    assert.equal(task.status, 'stopped')
    assert.equal(task.stop!.code, 'plan-contract-invalid')
    assert.equal(task.stop!.category, 'planning')
    assert.deepEqual(task.stop!.actions, ['resume', 'export'])
    assert.match(task.stopReason!, /未覆盖原文.*完成交旨/)
    assert.equal(task.activeAttempt, undefined)
    assert.equal(task.plan, undefined)
    assert.equal(task.rejections, 0)
    assert.equal(f.works, 0)
    assert.deepEqual(f.calls.map(c => c.role), ['plan', 'plan', 'plan'])
  } finally { f.close() }
})

for (const path of ['package.json', '.github/workflows/release.yml']) {
  test(`编辑 ${path} 可正常施工，门下独立复审而不要求生产授权或前置审批`, async () => {
    const f = fixture({ path })
    try {
      await f.pipeline.run(f.task.id)
      const task = f.store.get(f.task.id)
      assert.equal(task.status, 'delivered', task.stopReason)
      assert.deepEqual(f.calls.map(c => c.role), ['plan', 'work', 'review', 'gate'])
      assert.equal(task.preApproval, undefined)
      assert.equal(readFileSync(join(task.workspace!.cwd, path), 'utf8'), '正确')
    } finally { f.close() }
  })
}

test('原调用确认终止后自动接续，保留调用累计与失败档案', async () => {
  const f = fixture({ timeout: true })
  try {
    await f.pipeline.run(f.task.id)
    const task = f.store.get(f.task.id)
    assert.equal(task.status, 'delivered', task.stopReason)
    assert.equal(task.executionRetries, 1)
    assert.equal(task.attempts[0]!.termination, 'confirmed')
    assert.ok(task.attempts[0]!.error)
    assert.deepEqual(f.calls.map(c => c.role), ['plan', 'plan', 'work', 'review'])
  } finally { f.close() }
})

test('已有暂存和未跟踪正文成为独立基线，不混入本次成果、不改来源', async () => {
  const f = fixture({ attributed: true })
  try {
    writeFileSync(join(f.cwd, 'result.txt'), '用户旧正文')
    writeFileSync(join(f.cwd, 'notes.txt'), '用户笔记')
    execFileSync('git', ['-C', f.cwd, 'add', 'result.txt'])
    const status = execFileSync('git', ['-C', f.cwd, 'status', '--porcelain']).toString()
    await f.pipeline.run(f.task.id)
    const task = f.store.get(f.task.id)
    assert.equal(task.status, 'delivered', task.stopReason)
    assert.ok(task.workspace!.baselineTree)
    assert.equal(task.workspaceAttributed, true)
    assert.equal(task.writes![0]!.beforeContent, '用户旧正文')
    assert.deepEqual(task.artifacts.at(-1)!.files.map(f => f.path), ['result.txt'])
    assert.equal(readFileSync(join(task.workspace!.cwd, 'notes.txt'), 'utf8'), '用户笔记')
    assert.equal(readFileSync(join(f.cwd, 'result.txt'), 'utf8'), '用户旧正文')
    assert.equal(execFileSync('git', ['-C', f.cwd, 'status', '--porcelain']).toString(), status)
  } finally { f.close() }
})

test('原旨字符位置由系统计算，中文和 emoji 不要求模型计算 UTF16 偏移', () => {
  const original = '做一个🌦️页面；显示天气'
  const plan = { acceptance: { original, criteriaVersion: 1,
    requirements: [{ id: 'a', text: '做一个🌦️页面；' }, { id: 'b', text: '显示天气' }] } }
  const result = bindPlanPositions(plan, original) as typeof plan & { acceptance: { requirements: { start: number; end: number }[] } }
  assert.equal(result.acceptance.requirements[0]!.end, original.indexOf('显示天气'))
  assert.equal(result.acceptance.requirements[1]!.end, original.length)
  assert.equal('start' in plan.acceptance.requirements[0]!, false)
})

test('绑定原旨保留分隔符及尾部缺口，不猜需求映射、不更改模型输出', () => {
  const original = '功能：\n- 写入正文\n分工和预算'
  const plan = fixtureContract(original, { kind: 'answer', factors: { files: 0 }, scope: [], checks: [],
    observations: [{ id: 'o', text: '核对完整需求' }], criteria: [{ id: 'a', text: '完整' }] })
  plan.acceptance = { original: '功能：\n- 写入正文', criteriaVersion: 1,
    requirements: [{ id: 'r1', text: '功能', start: 0, end: 2 }, { id: 'r2', text: '写入正文', start: 6, end: 10 }] }
  const before = structuredClone(plan)
  const bound = bindPlanPositions(plan, original) as typeof plan
  assert.equal(bound.acceptance!.original, original)
  assert.throws(() => parsePlan(bound, { original }), /未覆盖全部原旨/)
  const details = planCorrectionDetails(plan, original)
  assert.match(details, /未覆盖原文 \[2,6\).*\\n- /)
  assert.match(details, /未覆盖原文 \[10,16\).*分工和预算/)
  assert.match(details, /需求 r2 未被任何验收条目的 requirementIds 引用/)
  assert.match(details, /引用了不存在的 req1/)
  assert.deepEqual(plan, before)
  const repaired = structuredClone(plan)
  repaired.acceptance!.requirements = [{ id: 'r1', text: original, start: 0, end: original.length }]
  assert.throws(() => parsePlan(bindPlanPositions(repaired, original), { original }), /映射/)
  // 手工提交计划保持严格合同，不替用户修正 original。
  assert.throws(() => parsePlan(repaired, { original }), /绑定原文/)
})

test('项目调查可查范围外上下文，拒绝路径越界和链接，不改任何文件', async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'npc-inspect-')))
  const cwd = join(home, 'project')
  mkdirSync(join(cwd, 'src'), { recursive: true })
  writeFileSync(join(cwd, 'package.json'), '{"scripts":{"check":"node check.js"}}')
  writeFileSync(join(cwd, 'src/app.ts'), 'const weather = 1')
  writeFileSync(join(cwd, '.env'), 'PRIVATE_SECRET=weather')
  writeFileSync(join(home, 'private.txt'), '外部正文')
  symlinkSync(join(home, 'private.txt'), join(cwd, 'link.txt'))
  const signal = new AbortController().signal
  try {
    assert.match(await inspectProject(cwd, { action: 'list', path: '.' }, signal), /package.json/)
    assert.match(await inspectProject(cwd, { action: 'search', path: '.', query: 'weather' }, signal), /src\/app.ts/)
    assert.match(await inspectProject(cwd, { action: 'read', path: 'package.json' }, signal), /scripts/)
    await assert.rejects(inspectProject(cwd, { action: 'read', path: '../private.txt' }, signal), /项目内|越界/)
    await assert.rejects(inspectProject(cwd, { action: 'read', path: 'link.txt' }, signal), /链接/)
    await assert.rejects(inspectProject(cwd, { action: 'read', path: '.env' }, signal), /项目内/)
    assert.doesNotMatch(await inspectProject(cwd, { action: 'search', path: '.', query: 'weather' }, signal), /PRIVATE_SECRET/)
    assert.equal(readFileSync(join(home, 'private.txt'), 'utf8'), '外部正文')
  } finally { rmSync(home, { recursive: true, force: true }) }
})

test('回放真实 WI-1 回奏：后续文件不能作为本项 remaining，不推断本项完成', () => {
  assert.throws(() => assertWorkResult({ status: 'progress', remaining: ['checks.mjs', 'README.md'] },
    ['lib.mjs', 'cli.mjs']), /本项范围外路径.*checks\.mjs.*README\.md/)
  assert.doesNotThrow(() => assertWorkResult({ status: 'completed', remaining: [] }, ['lib.mjs', 'cli.mjs']))
})

for (const subprocess of ['once', 'always'] as const) {
  test(`立项子进程能力不匹配 ${subprocess}：具体补正或准确停办，不开始不可执行计划`, async () => {
    const f = fixture({ subprocess })
    try {
      await f.pipeline.run(f.task.id)
      const task = f.store.get(f.task.id)
      assert.match(f.calls[1]!.prompt, /child_process.*同进程直接调用 CLI/)
      if (subprocess === 'once') assert.equal(task.status, 'delivered', task.stopReason)
      else {
        assert.equal(task.stop!.code, 'capability-unavailable')
        assert.equal(f.works, 0)
        assert.equal(f.calls.length, 3)
      }
    } finally { f.close() }
  })
}

test('XL 三项施工及十二次自测不挤占模型额度，回奏只读补正后走完全部质量门', async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'npc-xl-alignment-')))
  const cwd = join(home, 'repo')
  execFileSync('git', ['init', '--quiet', cwd])
  const store = new Store(join(home, 'state'))
  const task = store.intake({ source: 'xl-alignment', sessionId: 's', cwd, requestedGrade: 'XL',
    text: '工部实现核心和测试；礼部说明；独立验收并交旨' })
  const calls: RunInput[] = []
  const check = { id: 'all', command: process.execPath,
    args: ['-e', "const fs=require('node:fs'),a=require('node:assert');for(const p of ['lib.mjs','cli.mjs','checks.mjs','README.md'])a.equal(fs.readFileSync(p,'utf8'),'正确')"] }
  const pipeline = new Pipeline(store, { async run(input) {
    calls.push(input)
    if (input.role === 'plan') return { childId: input.attemptId, output: '计划', structured: fixtureContract(input, {
      kind: 'change', factors: { files: 4, domains: 2, risk: 'none', parallel: false },
      scope: ['lib.mjs', 'cli.mjs', 'checks.mjs', 'README.md'], criteria: [{ id: 'a', text: '四份产物正确' }],
      budget: 4, checks: [check], proposal: fixtureProposal, workItems: [
        { id: 'WI-1', role: '工部尚书', scope: ['lib.mjs', 'cli.mjs'], criteria: ['a'], dependsOn: [], goal: '核心' },
        { id: 'WI-2', role: '工部尚书', scope: ['checks.mjs'], criteria: ['a'], dependsOn: ['WI-1'], goal: '检查' },
        { id: 'WI-3', role: '礼部尚书', scope: ['README.md'], criteria: ['a'], dependsOn: ['WI-2'], goal: '说明' },
      ],
    }) }
    if (input.role === 'work') {
      if (input.correctionOnly) {
        assert.deepEqual(input.scope, [])
        assert.equal(input.executeCheck, undefined)
        assert.equal(capabilityProfile(input).readonly, true)
        assert.deepEqual(capabilityProfile(input).worktools, [])
        assert.match(input.prompt, /checks\.mjs.*README\.md/)
        return { childId: input.attemptId, output: '仅补正', structured: { status: 'completed', remaining: [] } }
      }
      assert.match(input.prompt, /本回奏仅描述当前子项/)
      for (const path of input.scope) writeFileSync(join(input.cwd!, path), '正确')
      if (input.version === 'WI-1') {
        for (let i = 0; i < 12; i++) await input.executeCheck!({ id: `self-${i}`, command: process.execPath,
          args: ['-e', `require('node:assert').equal(require('node:fs').readFileSync('${i % 2 ? 'cli.mjs' : 'lib.mjs'}','utf8'),'正确')`] }, input.signal)
        return { childId: input.attemptId, output: '【施工方案】完成核心\n【回奏】完成本WI-1',
          structured: { status: 'progress', remaining: ['checks.mjs', 'README.md'] } }
      }
      return { childId: input.attemptId, output: '【回奏】完成', structured: { status: 'completed', remaining: [] } }
    }
    return { childId: input.attemptId, output: '独立核验', structured: {
      version: input.version, intent: 'change', coversOriginal: true, verdict: 'pass', body: '核对实际证据',
      items: [{ id: 'a', passed: true, evidence: [`artifact:${input.version}`, ...(input.version!.startsWith('plan-') ? [] : ['check:all'])] }],
      reasons: [],
    } }
  } }, { allowedChecks: [] })
  try {
    await pipeline.run(task.id)
    const result = store.get(task.id)
    assert.equal(result.status, 'delivered', result.stopReason)
    assert.deepEqual(calls.map(c => c.role), ['plan', 'gate', 'work', 'work', 'work', 'work', 'review', 'gate', 'audit'])
    assert.equal(calls.filter(c => c.role === 'work' && !c.correctionOnly).length, 3)
    assert.equal(modelCalls(result), 9)
    assert.equal(result.commandCalls, 13)
    assert.equal(result.calls, 22)
    assert.equal(result.steps, 13)
    assert.deepEqual(result.workItemsDone!.map(i => i.id), ['WI-1', 'WI-2', 'WI-3'])
    assert.deepEqual(result.artifacts.map(a => a.attemptId), calls.filter(c => c.role === 'work' && !c.correctionOnly).map(c => c.attemptId))
    assert.match(result.attempts.find(a => a.id === result.artifacts[0]!.attemptId)!.output!, /完成本WI-1/)
    assert.equal(projectTask(result, []).budget.calls, 9)
    assert.equal(projectTask(result, []).budget.totalCalls, 22)
    assert.equal(result.checks.length, 1)
  } finally { store.close(); rmSync(home, { recursive: true, force: true }) }
})
