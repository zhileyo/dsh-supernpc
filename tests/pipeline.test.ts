import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, readFileSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { Store } from '../src/store.ts'
import { Pipeline, type Runner, type RunInput } from '../src/pipeline.ts'
import { modelCalls } from '../src/governance.ts'
import { fixtureContract, fixtureProposal } from './fixture-contract.ts'
import { claimWorkspace, releaseWorkspace } from '../src/workspace.ts'
import type { Grade } from '../src/domain.ts'

function fixture(options: { reject?: number; missing?: boolean; budget?: number; files?: string[]; extra?: string[]; workOutput?: string; requestedGrade?: Grade } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'onenpc-flow-'))
  const cwd = join(dir, 'work')
  const files = options.files ?? ['result.txt']
  execFileSync('git', ['init', cwd])
  const store = new Store(join(dir, 'data'))
  const calls: RunInput[] = []
  let workCount = 0
  const runner: Runner = {
    async run(input) {
      calls.push(input)
      if (options.missing) throw new Error('模型不可用')
      if (input.role === 'plan') return {
        childId: `plan-${calls.length}`, output: '诏令', structured: fixtureContract(input, {
          kind: 'change', factors: { files: 1, domains: 1, risk: 'none', parallel: false },
          scope: files, criteria: [{ id: 'ac1', text: '写入正确内容' }],
          checks: [{ id: 'c1', command: process.execPath, args: ['-e', "require('node:assert').equal(require('node:fs').readFileSync('result.txt','utf8'),'正确')"] }],
          ...(options.budget ? { budget: options.budget } : {}),
          ...(files.length > 10 ? { proposal: fixtureProposal } : {}),
        }),
      }
      if (input.role === 'work') {
        workCount++
        for (const path of files) writeFileSync(join(input.cwd!, path), '正确')
        for (const path of options.extra ?? []) writeFileSync(join(input.cwd!, path), '越界')
        return { childId: `worker-${workCount}`, output: options.workOutput ?? `【施工方案】\n做什么：写入 ${files.join('、')}\n如何验证：跑已授权命令\nDONE：退出码 0\n【回奏】\n- 状态：✅ 完成` }
      }
      return {
        childId: `reviewer-${calls.length}`, output: '独立评审正文', structured: {
          version: input.version, body: '核对实际正文及验证记录',
          intent: 'change', coversOriginal: true, criteriaVersion: 1,
          verdict: !input.version?.startsWith('plan-') && workCount <= (options.reject ?? 0) ? 'reject' : 'pass',
          items: [{ id: 'ac1', passed: input.version?.startsWith('plan-') || workCount > (options.reject ?? 0),
            evidence: [`artifact:${input.version}`, ...(input.version?.startsWith('plan-') ? [] : ['check:c1'])] }],
          reasons: !input.version?.startsWith('plan-') && workCount <= (options.reject ?? 0) ? ['请修正内容'] : [],
        },
      }
    },
  }
  const allowedChecks = [{ command: process.execPath, args: ['-e', "require('node:assert').equal(require('node:fs').readFileSync('result.txt','utf8'),'正确')"] }]
  const pipeline = new Pipeline(store, runner, { allowedChecks })
  const task = store.intake({ source: 's:m1', sessionId: 's', text: '修改文件', cwd, requestedGrade: options.requestedGrade })
  return { store, pipeline, runner, allowedChecks, calls, task, cwd, cleanup: () => { store.close(); rmSync(dir, { recursive: true }) } }
}

test('一句委托自动施工、实际验证、独立评审与交旨，重启可读取完整档案', async () => {
  const f = fixture()
  try {
    await f.pipeline.run(f.task.id)
    const result = f.store.get(f.task.id)
    assert.equal(result.status, 'delivered')
    assert.equal(readFileSync(join(result.workspace!.cwd, 'result.txt'), 'utf8'), '正确')
    assert.match(result.delivery!.report, /ac1/)
    assert.equal(result.checks[0].exitCode, 0)
    assert.deepEqual(f.calls.map(c => c.role), ['plan', 'work', 'review'])
    const exported = f.store.export(f.task.id)
    assert.equal(exported.format, 'onenpc.v3')
    assert.ok(exported.events.length > 0)
    assert.ok(exported.task.artifacts[0].files[0].content)
  } finally { f.cleanup() }
})
test('派单快照采用本会话角色配置，显示名称不改变施工与独立初审身份', async () => {
  const f = fixture()
  try {
    f.store.roleWrite('s', '工部尚书', {
      name: '施工官', duty: '工程施工', description: '逐项核对', instructions: '先读再改',
      prompt: '自定施工规程：全文进入执行，逐条回奏',
      model: { provider: 'custom', model: 'worker' },
    }, 0)
    await f.pipeline.run(f.task.id)
    const work = f.calls.find(c => c.role === 'work')!
    assert.equal(work.roleConfig?.name, '施工官')
    assert.deepEqual(work.roleConfig?.model, { provider: 'custom', model: 'worker' })
    assert.match(work.prompt, /先读再改/)
    assert.ok(work.prompt.includes('自定施工规程：全文进入执行，逐条回奏'))
    assert.match(work.prompt, /本次场景合同（work）/)
    assert.match(f.calls.find(c => c.role === 'plan')!.prompt, /本次场景合同（plan）/)
    const result = f.store.get(f.task.id)
    assert.equal(result.status, 'delivered')
    assert.equal(result.attempts.find(a => a.role === 'work')?.roleConfig?.revision, 1)
    assert.equal(result.attempts.find(a => a.role === 'work')?.roleConfig?.prompt, work.roleConfig?.prompt)
    assert.ok(f.calls.find(c => c.role === 'review')!.prompt.includes(f.calls.find(c => c.role === 'review')!.roleConfig!.prompt!))
    assert.equal(f.calls.find(c => c.role === 'review')?.roleConfig?.id, '刑部尚书')
    assert.equal(f.calls.find(c => c.role === 'review')?.roleConfig?.model, null)
    assert.match(f.calls.find(c => c.role === 'review')!.prompt, /本次场景合同（review）/)
  } finally { f.cleanup() }
})

test('点名礼部采用本会话施工配置且保留刑部独立初审', async () => {
  const f = fixture()
  try {
    f.store.save({ ...f.task, preferredRole: '礼部尚书' }, 'entry-preference')
    f.store.roleWrite('s', '礼部尚书', {
      name: '文书官', duty: '文档同步', description: '核对指引', instructions: '保留使用示例',
      model: { provider: 'custom', model: 'docs' },
    }, 0)
    await f.pipeline.run(f.task.id)
    assert.equal(f.store.get(f.task.id).status, 'delivered')
    assert.equal(f.calls.find(c => c.role === 'work')?.roleConfig?.id, '礼部尚书')
    assert.match(f.calls.find(c => c.role === 'work')!.prompt, /保留使用示例/)
    assert.equal(f.calls.find(c => c.role === 'review')?.roleConfig?.id, '刑部尚书')
  } finally { f.cleanup() }
})

test('下旨选M覆盖较低自动判级，普通修改最小独立核验，受理后拒绝人工改级', async () => {
  const f = fixture({ requestedGrade: 'M' })
  try {
    await f.pipeline.run(f.task.id)
    const result = f.store.get(f.task.id)
    assert.equal(result.status, 'delivered', result.stopReason)
    assert.equal(result.grade, 'M')
    assert.equal(result.requestedGrade, 'M')
    assert.equal(f.calls.some(c => c.role === 'gate'), false)
    assert.equal(f.calls.some(c => c.role === 'audit'), false)
    assert.ok(f.calls.some(c => c.role === 'review'))
    assert.match(f.calls.find(c => c.role === 'plan')!.prompt, /下旨品级.*M/)
    assert.throws(() => f.pipeline.updateGrade(result.id, { grade: 'XL', reason: '中途修改',
      sessionId: result.sessionId, expectedRevision: result.revision }), /下旨|人工改级/)
    assert.equal(f.store.get(result.id).revision, result.revision)
  } finally { f.cleanup() }
})

test('显式计划也遵守下旨品级，低品级不降低风险门槛，L级不跳过编成', async () => {
  const f = fixture()
  try {
    const task = f.store.intake({ source: 'explicit-M', sessionId: 's', text: '显式修改', cwd: f.cwd, requestedGrade: 'M',
      plan: fixtureContract('显式修改', { kind: 'change',
        factors: { files: 1, domains: 1, risk: 'none', parallel: false },
        scope: ['result.txt'], criteria: [{ id: 'ac1', text: '写入正确内容' }],
        checks: f.allowedChecks.map(c => ({ id: 'c1', ...c })) }) })
    await f.pipeline.run(task.id)
    const result = f.store.get(task.id)
    assert.equal(result.status, 'delivered', result.stopReason)
    assert.equal(result.grade, 'M')
    assert.equal(f.calls.some(c => c.role === 'gate'), false)
    assert.equal(f.calls.some(c => c.role === 'plan'), false)
  } finally { f.cleanup() }
  const low = fixture({ requestedGrade: 'S0', files: ['result.txt', 'a.txt', 'b.txt', 'c.txt'] })
  try {
    await low.pipeline.run(low.task.id)
    const result = low.store.get(low.task.id)
    assert.equal(result.status, 'delivered', result.stopReason)
    assert.equal(result.grade, 'M')
    assert.equal(result.requestedGrade, 'S0')
    assert.equal(low.calls.some(c => c.role === 'gate'), false)
  } finally { low.cleanup() }
  const high = fixture({ requestedGrade: 'L' })
  try {
    await high.pipeline.run(high.task.id)
    assert.equal(high.store.get(high.task.id).status, 'stopped')
    assert.equal(high.store.get(high.task.id).grade, 'L')
    assert.equal(high.calls.some(c => c.role === 'work'), false)
  } finally { high.cleanup() }
})

test('同仓冲突持久排队，前旨释放后自动办结后旨且不重做计划', async () => {
  const f = fixture()
  let entered!: () => void
  let release!: () => void
  const started = new Promise<void>(resolve => { entered = resolve })
  const blocked = new Promise<void>(resolve => { release = resolve })
  const original = f.runner.run.bind(f.runner)
  f.runner.run = async input => {
    if (input.taskId === f.task.id && input.role === 'work') { entered(); await blocked }
    return original(input)
  }
  const next = f.store.intake({ source: 's:m2', sessionId: 's', text: '修改另一文件', cwd: f.cwd })
  const first = f.pipeline.run(f.task.id)
  try {
    await started
    await f.pipeline.run(next.id)
    const waiting = f.store.get(next.id)
    assert.equal(waiting.status, 'queued')
    assert.ok('workspaceWait' in waiting)
    assert.equal(f.calls.filter(c => c.taskId === next.id && c.role === 'work').length, 0)
    release()
    await first
    assert.equal(f.store.get(next.id).status, 'delivered')
    assert.equal(f.calls.filter(c => c.taskId === next.id && c.role === 'plan').length, 1)
    assert.equal(f.store.get(next.id).rejections, 0)
  } finally { release(); await first; f.cleanup() }
})

test('重建流水线从持久等待恢复；未知执行与令牌变化不会解除前置', async () => {
  const f = fixture()
  try {
    f.store.save({ ...f.store.get(f.task.id), status: 'stopped', workspaceToken: 'original-owner',
      activeAttempt: 'unknown-execution' }, 'recovery-fixture')
    const next = f.store.intake({ source: 's:m2', sessionId: 's', text: '修改文件', cwd: f.cwd })
    f.store.save({ ...next, workspaceWait: { taskId: f.task.id, token: 'original-owner', source: f.cwd,
      at: new Date().toISOString() } }, 'workspace-waiting')
    const recovered = new Pipeline(f.store, f.runner, { allowedChecks: f.allowedChecks })
    await recovered.recover()
    await recovered.run(next.id)
    assert.equal(f.calls.length, 0)
    f.store.save({ ...f.store.get(f.task.id), activeAttempt: undefined, workspaceToken: 'different-owner' }, 'owner-changed')
    await recovered.recover()
    assert.equal(f.calls.length, 0)
    f.store.save({ ...f.store.get(f.task.id), workspaceToken: 'original-owner', rootState: 'unknown' }, 'root-unknown')
    await recovered.recover()
    assert.equal(f.calls.length, 0)
    f.store.save({ ...f.store.get(f.task.id), rootState: undefined }, 'owner-confirmed')
    await recovered.recover()
    assert.equal(f.store.get(next.id).status, 'delivered')
    assert.equal(f.store.get(next.id).workspaceWait, undefined)
  } finally { f.cleanup() }
})

test('Git共同目录的已知租约进入等待；外部占有不建立可自动解除的前置', async () => {
  const f = fixture()
  let lease: Awaited<ReturnType<typeof claimWorkspace>> | undefined
  try {
    lease = await claimWorkspace(f.cwd, f.task.id, 'known-owner')
    f.store.save({ ...f.store.get(f.task.id), status: 'stopped', workspaceToken: lease.token,
      workspaceLease: lease }, 'workspace-claimed')
    const next = f.store.intake({ source: 's:m2', sessionId: 's', text: '修改文件', cwd: f.cwd })
    await f.pipeline.run(next.id)
    assert.equal(f.store.get(next.id).status, 'queued')
    assert.equal(f.store.get(next.id).workspaceWait?.token, lease.token)
    assert.equal(f.calls.filter(c => c.role === 'work').length, 0)
    await f.pipeline.stop(next.id, true)
    await releaseWorkspace(lease)
    lease = await claimWorkspace(f.cwd, 'foreign-task', 'foreign-token')
    const foreign = f.store.intake({ source: 's:m3', sessionId: 's', text: '修改文件', cwd: f.cwd })
    await f.pipeline.run(foreign.id)
    assert.equal(f.store.get(foreign.id).status, 'stopped')
    assert.equal(f.store.get(foreign.id).stop?.code, 'workspace-conflict')
    assert.equal(f.store.get(foreign.id).workspaceWait, undefined)
    assert.equal(f.calls.filter(c => c.role === 'work').length, 0)
  } finally { if (lease) await releaseWorkspace(lease); f.cleanup() }
})

test('首驳自动重做，旧办差、旧版本及封驳原文完整保留', async () => {
  const f = fixture({ reject: 1 })
  try {
    await f.pipeline.run(f.task.id)
    const result = f.store.get(f.task.id)
    assert.equal(result.status, 'delivered')
    assert.equal(result.rejections, 1)
    assert.equal(result.artifacts.length, 2)
    assert.equal(result.reviews.length, 2)
    assert.equal(result.reviews[0].verdict, 'reject')
    assert.match(f.calls.filter(c => c.role === 'work')[1].prompt, /请修正内容/)
    assert.notEqual(result.artifacts[0].id, result.artifacts[1].id)
  } finally { f.cleanup() }
})

test('第三次封驳停止，不发起第四次施工', async () => {
  const f = fixture({ reject: 3 })
  try {
    await f.pipeline.run(f.task.id)
    assert.equal(f.store.get(f.task.id).status, 'stopped')
    assert.match(f.store.get(f.task.id).stopReason!, /三次/)
    assert.equal(f.calls.filter(c => c.role === 'work').length, 3)
  } finally { f.cleanup() }
})

test('缺模型停办，不能生成模拟交旨', async () => {
  const f = fixture({ missing: true })
  try {
    await f.pipeline.run(f.task.id)
    assert.equal(f.store.get(f.task.id).status, 'stopped')
    assert.equal(f.store.get(f.task.id).delivery, undefined)
  } finally { f.cleanup() }
})

test('启动对账遇到未结执行停办待核，不自动重派', async () => {
  const f = fixture()
  try {
    f.store.save({ ...f.task, status: 'running', activeAttempt: 'ambiguous' }, 'dispatched')
    await f.pipeline.recover()
    assert.equal(f.store.get(f.task.id).status, 'stopped')
    assert.match(f.store.get(f.task.id).stopReason!, /待核/)
    assert.equal(f.calls.length, 0)
  } finally { f.cleanup() }
})

test('既有用户改动纳入独立基线并保留来源原文', async () => {
  const f = fixture()
  try {
    writeFileSync(join(f.cwd, 'user.txt'), '用户文件')
    await f.pipeline.run(f.task.id)
    const task = f.store.get(f.task.id)
    assert.equal(task.status, 'delivered', task.stopReason)
    assert.equal(f.calls.filter(c => c.role === 'work').length, 1)
    assert.equal(task.artifacts.at(-1)!.files.some(file => file.path === 'user.txt'), false)
    assert.equal(readFileSync(join(f.cwd, 'user.txt'), 'utf8'), '用户文件')
  } finally { f.cleanup() }
})

test('错误结束保留宿主编号与输出，终止未确认时禁止续办', async () => {
  const f = fixture()
  const pipeline = new Pipeline(f.store, { async run(input) {
    input.onAccepted({ childId: 'real-child', messageId: 'real-message' })
    input.onOutput({ childId: 'real-child', output: '失败前正文', stopReason: 'error' })
    throw Object.assign(new Error('终止未确认'), { unsettled: true })
  } }, { allowedChecks: [] })
  try {
    await pipeline.run(f.task.id)
    const result = f.store.get(f.task.id)
    assert.equal(result.attempts[0].childId, 'real-child')
    assert.equal(result.attempts[0].messageId, 'real-message')
    assert.equal(result.attempts[0].output, '失败前正文')
    assert.equal(result.activeAttempt, result.attempts[0].id)
    assert.throws(() => pipeline.resume(result.id), /未结/)
  } finally { f.cleanup() }
})

test('调用预算恰好耗尽，不再调度施工', async () => {
  const f = fixture()
  const pipeline = new Pipeline(f.store, f.runner, { allowedChecks: f.allowedChecks, maxCalls: 1 })
  try {
    await pipeline.run(f.task.id)
    assert.equal(modelCalls(f.store.get(f.task.id)), 1)
    assert.equal(f.store.get(f.task.id).status, 'stopped')
    assert.match(f.store.get(f.task.id).stopReason!, /预算/)
    assert.equal(f.calls.length, 1)
  } finally { f.cleanup() }
})

test('环境 M 门下使用另一个子会话复审，复用刑部身份会停办', async () => {
  for (const reuse of [false, true]) {
    const f = fixture()
    const pipeline = new Pipeline(f.store, { async run(input) {
      const result = await f.runner.run(input)
      if (input.role === 'plan') {
        const plan = result.structured as any
        plan.factors.risk = 'environment'
        plan.proposal = fixtureProposal
      }
      if (input.role === 'gate' && !input.version?.startsWith('plan-') && reuse) {
        result.childId = f.calls.find(c => c.role === 'review')!.attemptId
      }
      if (input.role === 'review') result.childId = input.attemptId
      return result
    } }, { allowedChecks: f.allowedChecks })
    try {
      await pipeline.run(f.task.id)
      const task = f.store.get(f.task.id)
      assert.equal(task.status, reuse ? 'stopped' : 'delivered')
      assert.deepEqual(f.calls.map(c => c.role), ['plan', 'work', 'review', 'gate'])
      assert.equal(task.preApproval, undefined)
      if (reuse) assert.match(task.stopReason!, /独立子会话/)
      else assert.deepEqual(task.reviews.map(r => r.role), ['review', 'gate'])
    } finally { f.cleanup() }
  }
})

test('实际验证失败自动重做，失败输出留档且不能用旧成果通过', async () => {
  const f = fixture()
  let work = 0
  const pipeline = new Pipeline(f.store, { async run(input) {
    const result = await f.runner.run(input)
    if (input.role === 'work' && ++work === 1) writeFileSync(join(input.cwd!, 'result.txt'), '错误')
    return result
  } }, { allowedChecks: f.allowedChecks })
  try {
    await pipeline.run(f.task.id)
    const task = f.store.get(f.task.id)
    assert.equal(task.status, 'delivered')
    assert.equal(task.artifacts.length, 2)
    assert.notEqual(task.checks[0].exitCode, 0)
    assert.match(task.checks[0].output, /错误/)
    assert.equal(task.checks[1].exitCode, 0)
    assert.equal(task.reviews[0].version, task.artifacts[1].id)
    assert.match(f.calls.filter(c => c.role === 'work')[1].prompt, /错误/)
  } finally { f.cleanup() }
})

test('同一目录两单并发，后旨可撤回排队且前旨释放不再派单', async () => {
  const f = fixture()
  let started!: () => void
  const ready = new Promise<void>(resolve => { started = resolve })
  const pipeline = new Pipeline(f.store, { async run(input) {
    if (input.role !== 'work') return f.runner.run(input)
    started()
    await new Promise<void>(resolve => input.signal.addEventListener('abort', () => resolve(), { once: true }))
    input.signal.throwIfAborted()
    return { childId: input.attemptId, output: '' }
  } }, { allowedChecks: f.allowedChecks })
  try {
    const first = pipeline.run(f.task.id)
    await ready
    const second = f.store.intake({ source: 's:m2', sessionId: 's', text: '另一道旨意', cwd: f.cwd })
    await pipeline.run(second.id)
    assert.equal(f.store.get(second.id).status, 'queued')
    assert.equal(f.store.get(second.id).workspaceWait?.taskId, f.task.id)
    assert.equal(f.store.get(second.id).attempts.length, 1)
    await pipeline.stop(second.id, true)
    await pipeline.stop(f.task.id)
    await first
    assert.equal(f.store.get(second.id).status, 'cancelled')
    assert.equal(f.store.get(second.id).attempts.length, 1)
  } finally { f.cleanup() }
})

test('步骤预算达到上限立即中止，不产生交旨', async () => {
  const f = fixture()
  const pipeline = new Pipeline(f.store, { async run(input) {
    input.onStep()
    input.onStep()
    return f.runner.run(input)
  } }, { allowedChecks: f.allowedChecks, maxSteps: 1 })
  try {
    await pipeline.run(f.task.id)
    assert.equal(f.store.get(f.task.id).steps, 1)
    assert.equal(f.store.get(f.task.id).status, 'stopped')
    assert.match(f.store.get(f.task.id).stopReason!, /预算/)
    assert.equal(f.store.get(f.task.id).delivery, undefined)
  } finally { f.cleanup() }
})

test('撤旨中止在途执行，晚到输出不把终态恢复为交旨', async () => {
  const f = fixture()
  let started!: () => void
  const ready = new Promise<void>(resolve => { started = resolve })
  const pipeline = new Pipeline(f.store, { async run(input) {
    started()
    await new Promise<void>(resolve => input.signal.addEventListener('abort', () => resolve(), { once: true }))
    input.onOutput({ childId: input.attemptId, output: '晚到正文' })
    return { childId: input.attemptId, output: '晚到正文' }
  } }, { allowedChecks: [] })
  try {
    const job = pipeline.run(f.task.id)
    await ready
    await pipeline.stop(f.task.id, true)
    await job
    const task = f.store.get(f.task.id)
    assert.equal(task.status, 'cancelled')
    assert.equal(task.delivery, undefined)
    assert.equal(task.activeAttempt, undefined)
    assert.equal(task.attempts[0].output, '晚到正文')
    assert.throws(() => pipeline.resume(task.id))
  } finally { f.cleanup() }
})

test('无预设命令仍自动施工后直接进入刑部独立验收和交旨', async () => {
  const f = fixture()
  const pipeline = new Pipeline(f.store, f.runner, { allowedChecks: [] })
  try {
    await pipeline.run(f.task.id)
    const task = f.store.get(f.task.id)
    assert.equal(task.status, 'delivered', task.stopReason)
    assert.equal(task.probes?.length ?? 0, 0)
    assert.equal(readFileSync(join(task.workspace!.cwd, 'result.txt'), 'utf8'), '正确')
    assert.ok(task.checks.some(c => c.purpose === 'review' && c.exitCode === 0))
    assert.equal(task.checks.length, 1)
    assert.ok(task.checks.every(c => c.purpose === 'review'))
    assert.equal(f.store.events(task.id).some(e => e.kind === 'verified'), false)
    assert.equal(f.store.events(task.id).some(e => e.kind === 'phase' && e.detail === 'verify'), false)
    assert.ok(f.calls.some(c => c.role === 'review'))
  } finally { f.cleanup() }
})

test('任务可新建验证脚本，未匹配环境预设的检查仍执行并独立复跑', async () => {
  const f = fixture({ files: ['result.txt', 'verify.cjs'] })
  const pipeline = new Pipeline(f.store, { async run(input) {
    const result = await f.runner.run(input)
    if (input.role === 'plan') {
      const plan = result.structured as { checks: { id: string; command: string; args: string[] }[] }
      plan.checks = [{ id: 'c1', command: process.execPath, args: ['verify.cjs'] }]
    }
    if (input.role === 'work') writeFileSync(join(input.cwd!, 'verify.cjs'),
      "require('node:assert').equal(require('node:fs').readFileSync('result.txt','utf8'),'正确')")
    return result
  } }, { allowedChecks: f.allowedChecks })
  try {
    await pipeline.run(f.task.id)
    const task = f.store.get(f.task.id)
    assert.equal(task.status, 'delivered', task.stopReason)
    assert.equal(task.probes?.length ?? 0, 0)
    assert.ok(task.checks.some(c => c.purpose === 'review' && c.exitCode === 0 && c.args[0] === 'verify.cjs'))
    assert.ok(task.artifacts.at(-1)!.files.some(f => f.path === 'verify.cjs'))
  } finally { f.cleanup() }
})

test('恢复前成果被外部改写，拒绝重复施工', async () => {
  const f = fixture()
  try {
    await f.pipeline.run(f.task.id)
    const delivered = f.store.get(f.task.id)
    f.store.save({ ...delivered, status: 'stopped', delivery: undefined }, 'fixture-stop')
    writeFileSync(join(delivered.workspace!.cwd, 'result.txt'), '他人修改')
    await f.pipeline.resume(f.task.id)
    assert.equal(f.calls.filter(c => c.role === 'work').length, 1)
    assert.match(f.store.get(f.task.id).stopReason!, /成果已变化/)
  } finally { f.cleanup() }
})

test('施工方案与负证据入账，诏令带 b_t 与回奏格式要求', async () => {
  const f = fixture({ reject: 1, budget: 1 })
  try {
    await f.pipeline.run(f.task.id)
    const task = f.store.get(f.task.id)
    assert.equal(task.status, 'delivered')
    assert.ok(task.proposals.length >= 1)
    assert.match(task.proposals[0].body, /如何验证/)
    const work = f.calls.filter(c => c.role === 'work')
    assert.match(work[0].prompt, /【诏令 #TASK-/)
    assert.match(work[0].prompt, /本轮可捆绑编辑数 b_t：1/)
    assert.match(work[0].prompt, /【回奏】/)
    assert.match(work[1].prompt, /已证伪做法/)
    assert.equal(task.negative.length, 1)
    assert.match(task.negative[0].reason, /【封驳/)
    assert.match(task.delivery!.report, /【交旨回奏 #TASK-/)
  } finally { f.cleanup() }
})

test('每轮改动文件数超出 b_t 即封驳，三次后停办且不跑验证', async () => {
  const f = fixture({ budget: 1, files: ['a.txt', 'b.txt'] })
  let count = 0
  const pipeline = new Pipeline(f.store, { async run(input) {
    const result = await f.runner.run(input)
    if (input.role === 'work') {
      count++
      for (const path of ['a.txt', 'b.txt']) writeFileSync(join(input.cwd!, path), `第${count}轮`)
    }
    return result
  } }, { allowedChecks: f.allowedChecks })
  try {
    await pipeline.run(f.task.id)
    const task = f.store.get(f.task.id)
    assert.equal(task.status, 'stopped')
    assert.equal(task.rejections, 3, task.stopReason)
    assert.equal(task.negative.length, 3)
    assert.match(task.negative[0].reason, /b_t=1/)
    assert.equal(task.checks.length, 0)
    assert.equal(f.calls.filter(c => c.role === 'work').length, 3)
    assert.match(task.stopReason!, /三次封驳/)
  } finally { f.cleanup() }
})

test('声明文件规模提升判级，普通 M 独立核验，L 缺子任务停办', async () => {
  for (const count of [4, 11]) {
    const f = fixture({ files: ['result.txt', ...Array.from({ length: count - 1 }, (_, i) => `file-${i}.txt`)] })
    try {
      await f.pipeline.run(f.task.id)
      const result = f.store.get(f.task.id)
      assert.equal(result.grade, count === 4 ? 'M' : 'L')
      assert.equal(result.status, count === 4 ? 'delivered' : 'stopped')
      assert.equal(f.calls.filter(c => c.role === 'gate').length, 0)
      assert.equal(f.calls.filter(c => c.role === 'audit').length, 0)
      if (count === 11) {
        assert.equal(result.delivery, undefined)
        assert.match(result.stopReason!, /L\/XL.*子任务/)
      }
    } finally { f.cleanup() }
  }
})

test('预算按本轮计数，第二轮只补一个文件时累计两文件可交旨', async () => {
  const f = fixture({ budget: 1, reject: 1, files: ['result.txt', 'extra.txt'] })
  let count = 0
  const pipeline = new Pipeline(f.store, { async run(input) {
    const result = await f.runner.run(input)
    if (input.role === 'work' && ++count === 1) unlinkSync(join(input.cwd!, 'extra.txt'))
    return result
  } }, { allowedChecks: f.allowedChecks })
  try {
    await pipeline.run(f.task.id)
    const task = f.store.get(f.task.id)
    assert.equal(task.status, 'delivered')
    assert.equal(task.rejections, 1)
    assert.equal(task.artifacts.at(-1)!.files.length, 2)
    assert.equal(task.grade, 'S1')
  } finally { f.cleanup() }
})

test('越界改动按封驳处理，三次后停办并留下负证据', async () => {
  const f = fixture({ extra: ['stray.txt'] })
  try {
    await f.pipeline.run(f.task.id)
    const task = f.store.get(f.task.id)
    assert.equal(task.status, 'stopped')
    assert.equal(task.rejections, 3, task.stopReason)
    assert.match(task.negative[0].reason, /发现范围外改动/)
    assert.match(task.stopReason!, /三次封驳/)
    assert.equal(f.calls.filter(c => c.role === 'review').length, 0)
  } finally { f.cleanup() }
})

test('只读对账未知不解锁，精确终止确认后才清除在途身份', async () => {
  const f = fixture()
  let confirmed = false
  const pipeline = new Pipeline(f.store, {
    async run() { throw Object.assign(new Error('受理未知'), { unsettled: true }) },
    async reconcile() { return { termination: confirmed ? 'confirmed' : 'unknown', detail: '精确终止证据' } },
  }, { allowedChecks: f.allowedChecks })
  try {
    await pipeline.run(f.task.id)
    const active = f.store.get(f.task.id).activeAttempt
    assert.ok(active)
    await pipeline.reconcile(f.task.id)
    assert.equal(f.store.get(f.task.id).activeAttempt, active)
    assert.throws(() => pipeline.resume(f.task.id), /未结/)
    confirmed = true
    await pipeline.reconcile(f.task.id)
    assert.equal(f.store.get(f.task.id).activeAttempt, undefined)
    assert.equal(f.store.get(f.task.id).attempts[0]!.termination, 'confirmed')
    assert.equal(f.store.get(f.task.id).status, 'stopped')
  } finally { f.cleanup() }
})
