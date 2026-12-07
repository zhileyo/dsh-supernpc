import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Store } from '../src/store.ts'
import { Pipeline, type RunInput } from '../src/pipeline.ts'
import { fixtureContract } from './fixture-contract.ts'
import type { Context } from '@deepseek-ai/cordis'
import { assertObjectJsonSchema } from '@deepseek-ai/dsh-tools'
import { HarnessRunner, capabilityProfile } from '../src/host.ts'
import type { ReviewVerification } from '../src/pipeline.ts'
import type { AllowedCheck } from '../src/evidence.ts'
import type { ContainerExec } from '../src/container.ts'
import { contains } from '../src/evidence.ts'

function rerun(input: RunInput) {
  return (checkId: string, signal: AbortSignal) => input.requestReviewVerification!(checkId, signal, '核对检查在环境变化后的实际结果')
}

function reviewPass(input: RunInput) {
  return { childId: input.attemptId, output: '独立通过', structured: {
    version: input.version, verdict: 'pass', body: '真实核验', reasons: [],
    intent: 'change', coversOriginal: true, items: [{ id: 'ac', passed: true,
      evidence: [`artifact:${input.version}`, 'check:unit'] }],
  } }
}

async function withReview(action: (input: RunInput, store: Store, marker: string, allowedChecks: AllowedCheck[]) => Promise<void>,
  options: { maxCalls?: number; maxSteps?: number; resume?: boolean; loseContainer?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'npc-review-boundary-')), cwd = join(dir, 'source'), marker = join(dir, 'marker.txt')
  execFileSync('git', ['init', '-q', cwd])
  writeFileSync(marker, 'pass')
  const store = new Store(join(dir, 'ledger'))
  const code = `const fs=require('node:fs');const mode=fs.readFileSync(${JSON.stringify(marker)},'utf8');console.log('actual:'+mode);if(mode==='timeout'||mode==='cancel')while(true){};process.exit(mode==='fail'?9:0)`
  const check = { id: 'unit', command: process.execPath, args: ['-e', code] }
  const allowed: AllowedCheck = { ...check, readPaths: [marker] }
  const allowedChecks = [allowed]
  const containerExec: ContainerExec = async (_command, args) => {
    if (args[0] === 'image') return { exitCode: 0, stdout: JSON.stringify([{ Id: `sha256:${'b'.repeat(64)}`, RepoDigests: [`validator@sha256:${'b'.repeat(64)}`], Config: { Env: [] } }]), stderr: '' }
    if (args[0] === 'create') throw new Error('create response lost')
    return { exitCode: 1, stdout: '', stderr: 'daemon unavailable' }
  }
  const task = store.intake({ source: 'review-boundary', sessionId: 's', text: '修改正文并复跑', cwd })
  const pipeline = new Pipeline(store, { async run(input) {
    if (input.role === 'plan') return { childId: input.attemptId, output: '立项', structured: fixtureContract(input, {
      kind: 'change', factors: { files: 1, domains: 1, risk: 'none', parallel: false },
      scope: ['result.txt'], criteria: [{ id: 'ac', text: '正文齐备' }], checks: [check],
    }) }
    if (input.role === 'work') {
      assert.equal(input.requestReviewVerification, undefined)
      writeFileSync(join(input.cwd!, 'result.txt'), '正文')
      return { childId: input.attemptId, output: '【施工方案】写入正文\n【回奏】完成' }
    }
    if (options.loseContainer) allowed.container = { runtime: {
      kind: 'docker', executable: process.execPath, image: `validator@sha256:${'b'.repeat(64)}`,
    }, executable: '/usr/bin/node' }
    await action(input, store, marker, allowedChecks)
    const result = reviewPass(input)
    input.onOutput({ ...result, stopReason: 'completed' })
    input.onTerminated?.()
    return { ...result, stopReason: 'completed' }
  } }, { allowedChecks, containerExec, ...options })
  try {
    await pipeline.run(task.id)
    if (options.resume) await pipeline.resume(task.id)
    return store.export(task.id)
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }) }
}

test('正式刑部请求再次隔离执行 check id，自身证据不撤销自动复跑', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'npc-review-request-')), cwd = join(dir, 'source')
  execFileSync('git', ['init', '-q', cwd])
  const store = new Store(join(dir, 'ledger'))
  const check = { id: 'unit', command: process.execPath, args: ['-e', "console.log(require('node:fs').readFileSync('result.txt','utf8'))"] }
  const task = store.intake({ source: 'review-request', sessionId: 's', text: '修改正文并主动复跑', cwd })
  let reviewer!: RunInput
  try {
    const pipeline = new Pipeline(store, { async run(input) {
      if (input.role === 'plan') return { childId: input.attemptId, output: '立项', structured: fixtureContract(input, {
        kind: 'change', factors: { files: 1, domains: 1, risk: 'none', parallel: false },
        scope: ['result.txt'], criteria: [{ id: 'ac', text: '正文齐备' }], checks: [check],
      }) }
      if (input.role === 'work') {
        writeFileSync(join(input.cwd!, 'result.txt'), '真实正文')
        return { childId: input.attemptId, output: '【施工方案】写入正文\n【回奏】完成' }
      }
      reviewer = input
      const query = input.requestReviewVerification!
      const recorded = await query('unit', input.signal)
      assert.equal(recorded.source, 'recorded')
      const beforeQuery = store.get(task.id).calls
      await query('unit', input.signal)
      assert.equal(store.get(task.id).calls, beforeQuery)
      const request = rerun(input)
      if (typeof request !== 'function') throw new Error('正式 review RunInput 必须提供受控请求')
      const before = store.get(task.id)
      await assert.rejects(request!('unknown', input.signal), /授权|check/)
      assert.equal(store.get(task.id).calls, before.calls, '拒绝请求不得扣预算或执行')
      const result = await request!('unit', input.signal)
      assert.equal(result.taskId, task.id)
      assert.equal(result.attemptId, input.attemptId)
      assert.equal(result.version, input.version)
      assert.equal(result.checks.length, 1)
      assert.equal(result.checks[0]!.output.trim(), '真实正文')
      assert.equal(result.checks[0]!.exitCode, 0)
      assert.notEqual(result.checks[0]!.isolation!.cwd, input.cwd)
      return { childId: input.attemptId, output: '独立通过', structured: {
        version: input.version, verdict: 'pass', body: '真实核验', reasons: [],
        intent: 'change', coversOriginal: true, items: [{ id: 'ac', passed: true,
          evidence: [`artifact:${input.version}`, 'check:unit'] }],
      } }
    } }, { allowedChecks: [check] })
    await pipeline.run(task.id)
    const final = store.get(task.id)
    assert.equal(final.status, 'delivered', final.stopReason)
    assert.equal(final.checks.filter(c => c.purpose === 'review').length, 1)
    const attempt = final.attempts.find(a => a.id === reviewer.attemptId) as any
    assert.equal(attempt.reviewVerifications.length, 1)
    assert.equal(attempt.reviewVerifications[0].checks[0].output.trim(), '真实正文')
    assert.equal(readFileSync(join(final.workspace!.cwd, 'result.txt'), 'utf8'), '真实正文')
    await assert.rejects((reviewer as any).requestReviewVerification('unit', reviewer.signal), /结束|归属|状态/)
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('正式请求并发占位、三次上限及累计预算不可绕过', async () => {
  const result = await withReview(async (input, store) => {
    const request = rerun(input)
    const first = request('unit', input.signal)
    await assert.rejects(request('unit', input.signal), /并发/)
    await first
    await request('unit', input.signal)
    await request('unit', input.signal)
    const calls = store.get(input.taskId).calls
    await assert.rejects(request('unit', input.signal), /次数/)
    assert.equal(store.get(input.taskId).calls, calls)
  })
  assert.equal(result.task.status, 'delivered', result.task.stopReason)
  assert.equal(result.task.calls, 8)
  assert.equal(result.task.commandCalls, 5)
  assert.equal(result.task.steps, 5)
  // 模型额度用尽仍可查询/执行命令；命令受累计步骤额度约束。
  const modelLimited = await withReview(async input => {
    await rerun(input)('unit', input.signal)
  }, { maxCalls: 3 })
  assert.equal(modelLimited.task.status, 'delivered', modelLimited.task.stopReason)
  for (const options of [{ maxSteps: 3 }]) {
    const limited = await withReview(async (input, store) => {
      if (options.maxSteps) await rerun(input)('unit', input.signal)
      const before = store.get(input.taskId)
      await assert.rejects(rerun(input)('unit', input.signal), /预算/)
      assert.equal(store.get(input.taskId).calls, before.calls)
      const recorded = await input.requestReviewVerification!('unit', input.signal)
      assert.equal(recorded.source, 'recorded', '预算不足不应阻止读取已完成的独立证据')
      assert.equal(store.get(input.taskId).calls, before.calls)
    }, options)
    assert.equal(limited.task.status, 'delivered', limited.task.stopReason)
  }
})

test('移除环境配置不会继承原配置的额外读取权限', async () => {
  const result = await withReview(async (input, store, _marker, allowedChecks) => {
    const original = allowedChecks.splice(0)
    const before = store.get(input.taskId)
    const verification = await rerun(input)('unit', input.signal)
    assert.equal(verification.state, 'completed')
    assert.notEqual(verification.checks[0].exitCode, 0)
    assert.equal(store.get(input.taskId).calls, before.calls + 1)
    assert.equal(store.get(input.taskId).activeValidation, undefined)
    allowedChecks.push(...original)
  })
  assert.equal(result.task.status, 'stopped')
  assert.match(result.task.stopReason!, /主动复跑未通过/)
})

test('正式请求拒绝旧版本、旧 attempt、停办和取消授权，均不启动验证', async () => {
  const result = await withReview(async (input, store) => {
    const original = store.get(input.taskId)
    const variants = [
      { activeAttempt: 'other' }, { status: 'stopped' as const }, { phase: 'gate' as const },
      { cancellation: { attemptId: input.attemptId, at: new Date().toISOString() } },
      { artifacts: original.artifacts.map(a => ({ ...a, id: 'old-version' })) },
      { attempts: original.attempts.map(a => a.id === input.attemptId ? { ...a, resultVersion: 'old-version' } : a) },
      { attempts: original.attempts.map(a => a.id === input.attemptId ? { ...a, childId: 'other-child' } : a) },
      { artifacts: original.artifacts.map(a => ({ ...a, hash: 'other-hash' })) },
      { workspace: { ...original.workspace!, token: 'other-token' } },
      { plan: { ...original.plan!, checks: [{ id: 'unit', command: '/bin/sh', args: ['-c', 'false'] }] } },
    ]
    for (const patch of variants) {
      const current = store.get(input.taskId)
      store.save({ ...current, ...patch }, 'test-boundary')
      await assert.rejects(input.requestReviewVerification!('unit', input.signal), /状态|归属|版本/)
      store.save({ ...original, revision: store.get(input.taskId).revision }, 'test-restore')
    }
    const aborted = new AbortController()
    aborted.abort(new Error('已取消'))
    await assert.rejects(input.requestReviewVerification!('unit', aborted.signal), /已取消/)
    assert.equal(store.get(input.taskId).calls, original.calls)
    assert.equal(store.get(input.taskId).activeValidation, undefined)
  })
  assert.equal(result.task.status, 'delivered', result.task.stopReason)
})

test('主动复跑失败后续办不消费已完成模型的旧 pass，必须重新独立评审', async () => {
  let reviews = 0
  const result = await withReview(async (input, _store, marker) => {
    writeFileSync(marker, ++reviews === 1 ? 'fail' : 'pass')
    await rerun(input)('unit', input.signal)
  }, { resume: true })
  assert.equal(result.task.status, 'delivered', result.task.stopReason)
  assert.equal(reviews, 2, '失败请求不能借缓存模型 pass 绕过')
})

test('正式请求 OCI 适配器失联，模型消费工具错误也保留未知执行及租约', async () => {
  const result = await withReview(async input => {
    await assert.rejects(rerun(input)('unit', input.signal), /容器终止待核/)
  }, { loseContainer: true })
  assert.equal(result.task.status, 'stopped')
  assert.equal(result.task.delivery, undefined)
  assert.ok(result.task.activeValidation?.container)
  assert.ok(result.task.workspaceLease)
  const attempt = result.task.attempts.find(a => a.id === result.task.activeAttempt) as
    (typeof result.task.attempts)[number] & { reviewVerifications: ReviewVerification[] }
  assert.equal(attempt.role, 'review')
  assert.equal(attempt.state, 'unknown')
  assert.equal(attempt.reviewVerifications[0]!.state, 'unknown')
  assert.deepEqual(attempt.reviewVerifications[0]!.checks, [])
})

for (const mode of ['fail', 'timeout', 'cancel'] as const) {
  test(`正式主动复跑${mode}留实际输出，自称 pass 不能交旨`, { timeout: 60_000 }, async () => {
    const result = await withReview(async (input, store, marker) => {
      writeFileSync(marker, mode)
      const local = new AbortController()
      const request = rerun(input)('unit', local.signal)
      if (mode === 'cancel') {
        for (let i = 0; i < 1000 && store.get(input.taskId).activeValidation?.state !== 'running'; i++) {
          await new Promise(resolve => setTimeout(resolve, 10))
        }
        await new Promise(resolve => setTimeout(resolve, 200))
        local.abort(new Error('工具已取消'))
        await assert.rejects(request, /工具已取消/)
      } else {
        const evidence = await request
        assert.equal(evidence.checks[0]!.interrupted, mode === 'timeout' ? 'timeout' : undefined)
        assert.match(evidence.checks[0]!.output, new RegExp(`actual:${mode}`))
      }
    })
    assert.equal(result.task.status, 'stopped', result.task.stopReason)
    assert.equal(result.task.delivery, undefined)
    const attempt = result.task.attempts.find(a => a.role === 'review') as
      (typeof result.task.attempts)[number] & { reviewVerifications: ReviewVerification[] }
    const record = attempt.reviewVerifications[0]!
    assert.equal(record.taskId, result.task.id)
    assert.equal(record.attemptId, attempt.id)
    assert.equal(record.version, attempt.resultVersion)
    assert.match(record.checks[0]!.output, new RegExp(`actual:${mode}`))
    assert.notEqual(record.checks[0]!.exitCode, 0)
    assert.equal(record.checks[0]!.interrupted, mode === 'fail' ? undefined : mode === 'cancel' ? 'cancelled' : 'timeout')
    assert.equal(result.task.activeValidation, undefined)
    assert.equal(result.task.checks.filter(c => c.purpose === 'review').length, 1)
  })
}

for (const version of ['rc.1', 'rc.3']) {
  test(`Host ${version} 注册真实 SDK 支持的 npc_verify schema，仅 review 获请求权`, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'npc-review-host-'))
    const store = new Store(dir)
    let created!: (payload: any) => Promise<void>
    let invoked = 0
    const policy = { mode: 'workspace-write', workspaceRoot: dir, additionalWritableRoots: [] }
    const permissions = { get(name: string) {
      if (name === 'sandboxPolicy') return { resolve: () => policy, overrideOf: () => policy.mode }
      if (name === 'fs') return { resolve: async (path: string) => resolve(path), contains }
      if (name === 'approval') return {}
      return undefined
    } }
    const delegated: { type: string; body: unknown }[] = []
    const source = { ctx: permissions, session: { header: { cwd: dir }, append() {} },
      model: { current: () => ({ provider: 'p', model: 'm' }) } }
    const root = { id: 'root', ctx: permissions, session: { header: { cwd: dir },
      append(type: string, body: unknown) { delegated.push({ type, body }) } } }
    const ctx = {
      on(name: string, callback: typeof created) { if (name === 'agent/created') created = callback },
      llm: { listProviders: () => [{ id: 'p' }] },
      sessionController: { resolveAgent: async () => ({ agent: source }) },
      agents: { create: async (options: any) => {
        options.setup(permissions, root)
        return { agent: root, dispose: async () => {} }
      } },
      subagents: {
        getProvider: () => ({ capabilities: { agentPreset: true, outputSchema: true }, inheritsParentContext: false }),
        startActivation: async (spec: any) => {
          const request = version === 'rc.1' ? spec.request : spec
          assertObjectJsonSchema(request.outputSchema)
          const tools = new Map<string, any>()
          let guard!: (exec: { name: string }) => string | undefined
          await created({ agent: { id: spec.childId, ctx: { on() {}, tools: {
            guard(callback: typeof guard) { guard = callback }, register(tool: any) { tools.set(tool.name, tool) },
          } } } })
          if (spec.label === 'NPC review') {
            assert.deepEqual([...tools.keys()], ['npc_verify', 'npc_read'])
            const tool = tools.get('npc_verify')
            assertObjectJsonSchema(tool.parameters)
            assert.equal(guard({ name: 'npc_verify' }), undefined)
            for (const name of ['npc_write', 'npc_delete', 'shell', 'bash']) assert.match(guard({ name })!, /未获工具授权/)
            const signal = new AbortController().signal
            for (const args of [{ checkId: 'unit', command: '/bin/sh' }, { checkId: 'unit', version: 'old' },
              { checkId: 'unit', rerunReason: '' }, { checkId: 'unit', rerunReason: 1 }, []]) {
              await assert.rejects(tool.execute(args, { signal }), /仅接受/)
            }
            const cancelled = new AbortController()
            cancelled.abort(new Error('停止'))
            await assert.rejects(tool.execute({ checkId: 'unit' }, { signal: cancelled.signal }), /停止/)
            const output = JSON.parse(await tool.execute({ checkId: 'unit' }, { signal }))
            assert.equal(output.checkId, 'unit')
          } else {
            assert.equal(tools.has('npc_verify'), false)
            assert.match(guard({ name: 'npc_verify' })!, /未获工具授权/)
          }
          return { childId: spec.childId, result: Promise.resolve({ output: [], stopReason: 'completed' }), dispose: async () => {} }
        },
      },
    } as unknown as Context
    const runner = new HarnessRunner(ctx, store)
    try {
      const task = store.intake({ source: 'review-host', sessionId: 's', text: '评审' })
      for (const role of ['review', 'gate', 'audit', 'work'] as const) await runner.run({
        taskId: task.id, attemptId: role, version: 'v1', role, prompt: '核验', cwd: dir, scope: ['result.txt'],
        signal: new AbortController().signal, onStep() {}, onAccepted() {}, onOutput() {},
        requestReviewVerification: async (checkId, signal) => {
          signal.throwIfAborted()
          invoked++
          return { requestId: 'request', taskId: task.id, attemptId: role, version: 'v1', checkId, state: 'completed', checks: [] }
        },
      })
      assert.equal(invoked, 1)
      assert.ok(delegated.some(e => e.type === 'sandbox/mode'
        && (e.body as { mode: string }).mode === 'workspace-write'))
      assert.ok(delegated.some(e => e.type === 'approval/policy'
        && (e.body as { policy: string }).policy === 'never'))
      assert.deepEqual(capabilityProfile({ role: 'review', cwd: dir, scope: ['result.txt'] }).verificationtools, [])
    } finally { await runner.dispose(); store.close(); rmSync(dir, { recursive: true, force: true }) }
  })
}
