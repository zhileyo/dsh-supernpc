import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { Store } from '../src/store.ts'
import { Pipeline, type Runner, type RunInput } from '../src/pipeline.ts'
import { KnowledgeRepository } from '../src/knowledge.ts'
import { fixtureContract, fixtureProposal } from './fixture-contract.ts'
import { modelCalls } from '../src/governance.ts'

function fixture(options: { large?: boolean; crash?: boolean; reject?: boolean; early?: number; attributed?: boolean; invalid?: boolean; progress?: boolean; missingCorrection?: boolean; validCorrection?: boolean; malformedPreApproval?: 'once' | 'always' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'onenpc-governance-'))
  const cwd = join(dir, 'source')
  execFileSync('git', ['init', '-q', cwd])
  const store = new Store(join(dir, 'ledger'))
  const knowledge = new KnowledgeRepository(store.directory)
  const calls: RunInput[] = []
  const check = { id: 'test', command: process.execPath, args: ['-e', "require('node:assert').equal(require('node:fs').readFileSync('a.txt','utf8'),'ok')"] }
  const runner: Runner = {
    writeEvidence: options.attributed,
    async run(input) {
      calls.push(input)
      if (input.role === 'plan') return { childId: input.attemptId, output: '拆解', structured: fixtureContract(input, {
        kind: 'change', factors: { files: options.large ? 12 : 1, domains: 1, risk: 'none', parallel: false },
        scope: options.large || options.progress ? ['a.txt', 'b.txt'] : ['a.txt'], criteria: [{ id: 'a', text: '正文为ok' }], checks: [check],
        ...(options.large ? { proposal: fixtureProposal, workItems: [
          { id: 'code', role: '工部尚书', goal: '施工', scope: ['a.txt'], criteria: ['a'], dependsOn: [] },
          { id: 'docs', role: '礼部尚书', goal: '文档', scope: ['b.txt'], criteria: ['a'], dependsOn: ['code'] },
        ] } : {}),
      }) }
      if (input.role === 'work') {
        if (input.correctionOnly) return { childId: input.attemptId, output: '格式补正', stopReason: 'completed',
          ...(options.missingCorrection ? {} : { structured: { status: 'completed', remaining: options.validCorrection ? [] : ['a.txt'] } }) }
        const workerCount = calls.filter(c => c.role === 'work').length
        const paths = options.progress ? [workerCount === 1 ? 'a.txt' : 'b.txt'] : input.scope
        for (const path of paths) {
          const previous = existsSync(join(input.cwd!, path)) ? readFileSync(join(input.cwd!, path), 'utf8') : null
          writeFileSync(join(input.cwd!, path), 'ok')
          if (options.attributed) {
            const current = store.get(input.taskId)
            store.save({ ...current, writes: [...(current.writes ?? []), {
              id: randomUUID(), attemptId: input.attemptId, path, state: 'written', at: new Date().toISOString(),
              beforeHash: previous === null ? null : createHash('sha256').update(previous).digest('hex'),
              afterHash: createHash('sha256').update('ok').digest('hex'),
            }] }, 'fixture-write')
          }
        }
        if (options.crash) {
          input.onAccepted({ childId: input.attemptId, rootId: 'root', messageId: 'message' })
          throw Object.assign(new Error('模拟投影保存前退出'), { unsettled: true })
        }
        return { childId: input.attemptId, output: '【施工方案】写正文\n【回奏】遗留：无', stopReason: 'completed',
          ...(options.invalid ? { structured: { status: 'completed', remaining: ['a.txt'] } }
            : options.progress ? { structured: { status: workerCount === 1 ? 'progress' : 'completed', remaining: workerCount === 1 ? ['b.txt'] : [] } } : {}) }
      }
      const pre = input.version?.startsWith('plan-')
      const malformed = pre && options.malformedPreApproval && (!input.correctionOnly || options.malformedPreApproval === 'always')
      return { childId: input.attemptId, output: '审查', structured: {
        version: malformed ? `artifact:${input.version}` : input.version, intent: 'change', coversOriginal: true,
        criteriaVersion: store.get(input.taskId).criteriaVersion ?? 1, verdict: options.reject ? 'reject' : 'pass',
        body: '独立核验' + (pre ? '\na：范围、依赖和验证方案均符合原旨' : ''),
        items: [{ id: 'a', passed: !options.reject, evidence: malformed
          ? [`artifact:${input.version} — a：范围、依赖和验证方案均符合原旨`]
          : [`artifact:${input.version}`, ...(pre ? [] : ['check:test'])] }],
        reasons: options.reject ? ['相同缺陷需换方案'] : [],
      } }
    },
    async reconcile(task, attempt) {
      return { termination: 'confirmed', evidence: 'journal-completed', detail: '精确完成日志',
        result: { childId: attempt.childId!, rootId: task.rootId, messageId: 'message', output: '【回奏】已完成正文', stopReason: 'completed' } }
    },
  }
  const pipeline = new Pipeline(store, runner, { allowedChecks: [check], knowledge, sameDefectLimit: options.early })
  const task = store.intake({ source: 's:1', sessionId: 's', text: '修改正文', cwd })
  return { task, store, runner, pipeline, calls, check, cleanup() { knowledge.close(); store.close(); rmSync(dir, { recursive: true, force: true }) } }
}

test('L本地子任务先独立准奏再按依赖施工，最终正文另审', async () => {
  const f = fixture({ large: true })
  try {
    const official = f.store.roleRead('s', '礼部尚书')
    f.store.roleWrite('s', '礼部尚书', { ...official, model: { provider: 'p', model: 'docs' } }, official.revision)
    await f.pipeline.run(f.task.id)
    const task = f.store.get(f.task.id)
    assert.equal(task.status, 'delivered', task.stopReason)
    assert.deepEqual(f.calls.map(c => c.role), ['plan', 'gate', 'work', 'work', 'review', 'gate', 'audit'])
    assert.ok(f.calls[1]!.version?.startsWith('plan-'))
    assert.equal(f.calls[2]!.roleConfig?.id, '工部尚书')
    assert.equal(f.calls[3]!.roleConfig?.id, '礼部尚书')
    assert.deepEqual(f.calls[3]!.roleConfig?.model, { provider: 'p', model: 'docs' })
    assert.deepEqual(task.workItemsDone?.map(i => i.id), ['code', 'docs'])
    assert.equal(task.delivery?.manifest?.acceptance.length, 1)
    assert.equal(task.checks.filter(c => c.purpose === 'review').length, 1)
    assert.equal(task.checks.length, 1)
    assert.notEqual(task.checks[0]!.isolation?.cwd, task.workspace!.cwd)
  } finally { f.cleanup() }
})

test('前置评审版本与引用混合错误一次逐字段补正后批准，不重评或运行检查', async () => {
  const f = fixture({ large: true, malformedPreApproval: 'once' })
  try {
    await f.pipeline.run(f.task.id)
    const task = f.store.get(f.task.id)
    assert.equal(task.status, 'delivered', task.stopReason)
    const calls = f.calls.filter(c => c.version?.startsWith('plan-'))
    assert.equal(calls.length, 2)
    assert.match(calls[0]!.prompt, /引用与论证分离/)
    assert.equal(calls[1]!.correctionOnly, true)
    assert.match(calls[1]!.prompt, /version：实际="artifact:plan-.*；期望="plan-/)
    assert.match(calls[1]!.prompt, /items\[0\]\.evidence（a）：实际=.* — a：.*；期望=\["artifact:plan-/)
    assert.match(calls[1]!.prompt, /论证完整移入 body 并保留验收 id/)
    assert.equal(calls[1]!.executeCheck, undefined)
    assert.equal(calls[1]!.requestReviewVerification, undefined)
    assert.deepEqual(task.preApproval!.review.items[0]!.evidence, [`artifact:${calls[0]!.version}`])
    assert.match(task.preApproval!.review.body, /a：范围、依赖和验证方案均符合原旨/)
    assert.equal(task.preApproval!.review.verdict, 'pass')
    assert.equal(task.rejections, 0)
    assert.equal(f.calls.filter(c => c.role === 'work').length, 2)
    assert.equal(task.checks.filter(c => c.purpose === 'review').length, 1)
  } finally { f.cleanup() }
})

test('前置评审持续返回引用加论证不能自动冒充批准，两次补正后不施工', async () => {
  const f = fixture({ large: true, malformedPreApproval: 'always' })
  try {
    await f.pipeline.run(f.task.id)
    const task = f.store.get(f.task.id)
    assert.equal(task.status, 'stopped')
    assert.deepEqual(f.calls.map(c => c.role), ['plan', 'gate', 'gate', 'gate'])
    assert.equal(task.preApproval, undefined)
    assert.equal(task.artifacts.length, 0)
    assert.equal(task.checks.length, 0)
    assert.equal(task.rejections, 0)
    for (const call of f.calls.slice(2)) {
      assert.match(call.prompt, /items\[0\]\.evidence（a）：实际=.*；期望=/)
      assert.equal(call.correctionOnly, true)
    }
  } finally { f.cleanup() }
})

test('跨进程完成结果接回施工阶段，不能重复施工或重新计调用', async () => {
  const f = fixture({ crash: true })
  try {
    await f.pipeline.run(f.task.id)
    assert.ok(f.store.get(f.task.id).activeAttempt)
    await f.pipeline.reconcile(f.task.id)
    await f.pipeline.resume(f.task.id)
    const task = f.store.get(f.task.id)
    assert.equal(task.status, 'delivered', task.stopReason)
    assert.equal(f.calls.filter(c => c.role === 'work').length, 1)
    assert.equal(modelCalls(task), 3)
  } finally { f.cleanup() }
})

test('验收修订保留旧评审，标准新版本强制重新核验', async () => {
  const f = fixture()
  try {
    await f.pipeline.run(f.task.id)
    const old = f.store.get(f.task.id)
    f.store.save({ ...old, status: 'stopped', delivery: undefined }, 'test-stop')
    f.pipeline.updateCriteria(old.id, [{ ...old.plan!.criteria[0]!, text: '正文必须是ok且覆盖原旨' }], '补充标准')
    const revised = f.store.get(old.id)
    assert.deepEqual(revised.reviews, old.reviews)
    await f.pipeline.resume(old.id)
    const final = f.store.get(old.id)
    assert.equal(final.status, 'delivered', final.stopReason)
    assert.equal(final.delivery?.manifest?.criteriaVersion, 2)
    assert.equal(final.reviews.length, 2)
  } finally { f.cleanup() }
})

test('重复同类缺陷可提前断路，历史和结构化恢复条件保留', async () => {
  const f = fixture({ reject: true, early: 2 })
  try {
    await f.pipeline.run(f.task.id)
    const task = f.store.get(f.task.id)
    assert.equal(task.status, 'stopped')
    assert.equal(task.rejections, 2)
    assert.equal(task.negative.length, 2)
    assert.equal(task.stop?.category, 'quality')
    assert.throws(() => f.pipeline.resume(task.id), /断路/)
  } finally { f.cleanup() }
})

test('预算扩容只生效于当前任务，额度与累计调用不清零', async () => {
  const f = fixture()
  try {
    const initial = f.store.get(f.task.id)
    f.store.save({ ...initial, limits: { maxCalls: 1, maxSteps: 80 } }, 'test-limit')
    await f.pipeline.run(initial.id)
    assert.equal(modelCalls(f.store.get(initial.id)), 1)
    assert.equal(f.store.get(initial.id).stop?.remaining.calls, 0)
    f.pipeline.expandBudget(initial.id, 4, 100, '恢复办理')
    await f.pipeline.resume(initial.id)
    assert.equal(f.store.get(initial.id).status, 'delivered')
    assert.equal(modelCalls(f.store.get(initial.id)), 3)
  } finally { f.cleanup() }
})

test('已留失败现场的真实写入链按不可变施工前快照恢复，不重复施工', async () => {
  const f = fixture({ crash: true, attributed: true })
  try {
    await f.pipeline.run(f.task.id)
    const stopped = f.store.get(f.task.id)
    assert.equal(stopped.workspaceAttributed, true, stopped.stopReason)
    assert.equal(stopped.attempts.at(-1)?.beforeSnapshot?.files.length, 0)
    await f.pipeline.reconcile(f.task.id)
    await f.pipeline.resume(f.task.id)
    const final = f.store.get(f.task.id)
    assert.equal(final.status, 'delivered', final.stopReason)
    assert.equal(f.calls.filter(c => c.role === 'work').length, 1)
  } finally { f.cleanup() }
})

test('非法 completed 不提交子任务完成标记，续办不能跳到下一项', async () => {
  const f = fixture({ large: true, invalid: true })
  try {
    await f.pipeline.run(f.task.id)
    assert.match(f.store.get(f.task.id).stopReason!, /施工回奏补正两次后仍无效/)
    assert.equal(f.store.get(f.task.id).stop!.code, 'work-contract-invalid')
    assert.equal(f.store.get(f.task.id).workItemsDone?.length ?? 0, 0)
    assert.equal(f.store.get(f.task.id).artifacts.length, 0)
    await f.pipeline.resume(f.task.id)
    assert.equal(f.calls.filter(c => c.role === 'work' && !c.correctionOnly).length, 1, '补正不能重新施工')
    assert.equal(f.store.get(f.task.id).workItemsDone?.length ?? 0, 0)
  } finally { f.cleanup() }
})

test('补正省略结构化结果不能沿用旧回奏兼容口径跳过校验', async () => {
  const f = fixture({ large: true, invalid: true, missingCorrection: true })
  try {
    await f.pipeline.run(f.task.id)
    const stopped = f.store.get(f.task.id)
    assert.equal(stopped.stop!.code, 'work-contract-invalid')
    assert.match(stopped.stopReason!, /不能省略 status\/remaining/)
    assert.equal(stopped.artifacts.length, 0)
    assert.equal(f.calls.filter(c => c.correctionOnly).length, 2)
    await f.pipeline.resume(f.task.id)
    assert.equal(f.calls.filter(c => c.role === 'work' && !c.correctionOnly).length, 1)
    assert.equal(f.calls.filter(c => c.correctionOnly).length, 2, '补正上限绑定原尝试，续办不能清零')
  } finally { f.cleanup() }
})

test('补正结算投影失败后恢复原施工和已落账补正，不重复写文件或调用补正', async () => {
  const f = fixture({ invalid: true, validCorrection: true })
  const save = f.store.save.bind(f.store)
  let crash = true
  f.store.save = (task, event, detail) => {
    if (crash && event === 'work-correction-settled') { crash = false; throw new Error('correction projection failed') }
    return save(task, event, detail)
  }
  try {
    await f.pipeline.run(f.task.id)
    assert.equal(f.store.get(f.task.id).status, 'stopped')
    await f.pipeline.resume(f.task.id)
    assert.equal(f.store.get(f.task.id).status, 'delivered', f.store.get(f.task.id).stopReason)
    assert.equal(f.calls.filter(c => c.role === 'work' && !c.correctionOnly).length, 1)
    assert.equal(f.calls.filter(c => c.correctionOnly).length, 1)
  } finally { f.cleanup() }
})

test('progress 原子投影前崩溃，恢复消费结果并推进轮次，不重复第一轮施工', async () => {
  const f = fixture({ progress: true, attributed: true })
  const save = f.store.save.bind(f.store)
  let crash = true
  f.store.save = (task, event, detail) => {
    if (crash && event === 'progress') { crash = false; throw new Error('progress projection failed') }
    return save(task, event, detail)
  }
  try {
    await f.pipeline.run(f.task.id)
    assert.equal(f.store.get(f.task.id).attempts.at(-1)?.consumed, false)
    await f.pipeline.resume(f.task.id)
    const final = f.store.get(f.task.id)
    assert.equal(final.status, 'delivered', final.stopReason)
    assert.equal(final.round, 2)
    assert.equal(f.calls.filter(c => c.role === 'work').length, 2)
    assert.equal(final.artifacts.length, 2)
  } finally { f.cleanup() }
})

test('L 部分施工后修订验收，失效受影响项并重新准奏，不能直接进入核验', async () => {
  const f = fixture({ large: true })
  const save = f.store.save.bind(f.store)
  let pause = true
  f.store.save = (task, event, detail) => {
    const result = save(task, event, detail)
    if (pause && event === 'artifact' && task.workItemsDone?.length === 1) {
      pause = false
      save({ ...result, status: 'stopped' }, 'fixture-pause')
      throw new Error('pause after first item')
    }
    return result
  }
  try {
    await f.pipeline.run(f.task.id)
    f.pipeline.updateCriteria(f.task.id, [{ ...f.store.get(f.task.id).plan!.criteria[0]!, text: '新版正文仍须ok，且两项完整' }], '补全')
    assert.equal(f.store.get(f.task.id).phase, 'work')
    assert.equal(f.store.get(f.task.id).workItemsDone?.length, 0)
    await f.pipeline.resume(f.task.id)
    const final = f.store.get(f.task.id)
    assert.equal(final.status, 'delivered', final.stopReason)
    assert.equal(f.calls.filter(c => c.role === 'gate' && c.version?.startsWith('plan-')).length, 2)
    assert.equal(f.calls.filter(c => c.role === 'work').length, 3)
    assert.equal(final.workItemsDone?.length, 2)
  } finally { f.cleanup() }
})

test('前置封驳重拟方案更换检查，新命令启动失败须在施工前留探针并停办', async () => {
  const f = fixture({ large: true })
  const original = f.runner.run.bind(f.runner)
  const bad = { id: f.check.id, command: '/nonexistent-onenpc-validator', args: [] }
  let plans = 0, gates = 0
  f.runner.run = async input => {
    const result = await original(input)
    if (input.role === 'plan' && ++plans === 2) {
      result.structured = fixtureContract(input, { ...(result.structured as any), checks: [bad] })
    }
    if (input.role === 'gate' && input.version?.startsWith('plan-') && ++gates === 1) {
      const review = result.structured as any
      review.verdict = 'reject'
      review.items[0].passed = false
      review.reasons = ['需更换可用的验证方案']
    }
    return result
  }
  try {
    await new Pipeline(f.store, f.runner, { allowedChecks: [f.check, bad] }).run(f.task.id)
    const stopped = f.store.get(f.task.id)
    assert.equal(stopped.status, 'stopped')
    assert.equal(plans, 2)
    assert.equal(f.calls.filter(c => c.role === 'work').length, 0)
    assert.ok(stopped.probes?.some(c => c.id === bad.id && c.command === bad.command && c.interrupted === 'start-failed'), stopped.stopReason)
    assert.equal(gates, 1, '新能力未确认，不能批准施工')
  } finally { f.cleanup() }
})
