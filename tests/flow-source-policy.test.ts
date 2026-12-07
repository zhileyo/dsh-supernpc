import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import type { Agent, CreateAgentOptions, ResumeAgentOptions } from '@deepseek-ai/dsh-agent'
import { SessionStore, type SessionId } from '@deepseek-ai/dsh-session'
import { SessionProjectionRegistry } from '@deepseek-ai/dsh-session-projection'
import { SandboxPolicyService, setSandboxMode } from '@deepseek-ai/dsh-sandbox-policy'
import { SandboxedFileSystem } from '@deepseek-ai/dsh-fs-sandbox'
import { ApprovalService, setApprovalPolicy } from '@deepseek-ai/dsh-user-approval'
import type { SandboxMode } from '@deepseek-ai/dsh-sandbox'
import { appendDelegatedPolicyOverrides, captureDelegatedPolicyOverrides } from '@deepseek-ai/dsh-subagent'
import { mkdtempSync, mkdirSync, rmSync, existsSync, readFileSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../src/store.ts'
import { HarnessRunner } from '../src/host.ts'
import type { RunInput } from '../src/pipeline.ts'

// Real SDK Session/Policy/FS; fake Agent factories and activation, no model calls.
async function fixture(defaultMode: SandboxMode = 'workspace-write', override?: SandboxMode, extraRoot = false) {
  const dir = mkdtempSync(join(tmpdir(), 'npc-flow-source-policy-'))
  const cwd = join(dir, 'source')
  const copy = join(dir, 'copy')
  mkdirSync(cwd)
  mkdirSync(copy)
  const sdk = new Context()
  const sessions = await sdk.plugin(SessionStore)
  const projections = await sdk.plugin(SessionProjectionRegistry)
  const policy = await sdk.plugin(SandboxPolicyService, { mode: defaultMode, workspaceRoot: cwd,
    additionalWritableRoots: extraRoot ? [copy] : [] })
  const approval = await sdk.plugin(ApprovalService, { policy: 'ask' })
  const fs = await sdk.plugin(SandboxedFileSystem, { cwd })
  const sourceSession = sdk.sessions.create('flow-source' as SessionId, { meta: { cwd } })
  if (override) setSandboxMode(sourceSession, override)
  const source = { id: sourceSession.id, ctx: sdk, session: sourceSession,
    model: { current: () => ({ provider: 'fake', model: 'no-credentials' }) } } as unknown as Agent
  const store = new Store(join(dir, 'ledger'))
  const task = store.intake({ source: 'flow-policy', sessionId: sourceSession.id, cwd, text: '修改 a.txt' })
  let root: Agent | undefined
  let creates = 0
  let resumes = 0
  let starts = 0
  let beforeSetup: (() => void) | undefined
  let beforeActivation: (() => void) | undefined
  const enter = async (id: SessionId, setup: CreateAgentOptions['setup']) => {
    const session = sdk.sessions.get(id) ?? sdk.sessions.create(id, { meta: { cwd } })
    root = { id, ctx: sdk, session } as Agent
    beforeSetup?.()
    await setup?.(sdk, root)
    return { agent: root, dispose: async () => {} }
  }
  const ctx = {
    on() {},
    sessionController: { resolveAgent: async () => ({ agent: source }) },
    llm: { listProviders: () => [{ id: 'fake' }] },
    agents: {
      create: async (options: CreateAgentOptions) => { creates++; return enter(options.sessionId, options.setup) },
      resume: async (options: ResumeAgentOptions) => { resumes++; return enter(options.resumeSessionId, options.setup) },
    },
    subagents: {
      getProvider: () => ({ capabilities: { agentPreset: true, outputSchema: true }, inheritsParentContext: false }),
      startActivation: async (spec: { childId: SessionId; parent: Agent }) => {
        starts++
        beforeActivation?.()
        const child = sdk.sessions.create(spec.childId, { meta: { cwd: copy } })
        appendDelegatedPolicyOverrides(child, captureDelegatedPolicyOverrides(spec.parent))
        return { childId: child.id, messageId: `message-${child.id}`,
          result: Promise.resolve({ output: [], stopReason: 'completed' }), dispose: async () => {} }
      },
    },
  } as unknown as Context
  const runner = new HarnessRunner(ctx, store)
  const input = (role: RunInput['role'] = 'work'): RunInput => ({
    taskId: task.id, attemptId: `attempt-${starts}-${role}`, role, prompt: '执行',
    cwd: copy, scope: ['a.txt'], signal: new AbortController().signal,
    onStep() {}, onAccepted() {}, onOutput() {},
  })
  return {
    sdk, source, sourceSession, store, task, runner, cwd, copy, input,
    counts: () => ({ creates, resumes, starts }), root: () => root!,
    beforeSetup(callback: () => void) { beforeSetup = callback },
    beforeActivation(callback: () => void) { beforeActivation = callback },
    async close() {
      await runner.dispose()
      store.close()
      await fs.dispose()
      await approval.dispose()
      await policy.dispose()
      await projections.dispose()
      await sessions.dispose()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

test('真实 SDK FS：来源 read-only 拒绝写入，workspace-write 允许且不需模型', async () => {
  const f = await fixture('workspace-write', 'read-only')
  try {
    const target = await f.sdk.fs.resolve('a.txt', { cwd: f.cwd })
    await assert.rejects(f.sdk.fs.writeText(target, 'denied', undefined, undefined,
      f.sdk.sandboxPolicy.resolve({ session: f.sourceSession })),
    (error: any) => error.code === 'FS_SANDBOX_DENIED')
    assert.equal(existsSync(join(f.cwd, 'a.txt')), false)
    setSandboxMode(f.sourceSession, 'workspace-write')
    await f.sdk.fs.writeText(target, 'allowed', undefined, undefined,
      f.sdk.sandboxPolicy.resolve({ session: f.sourceSession }))
    assert.equal(readFileSync(join(f.cwd, 'a.txt'), 'utf8'), 'allowed')
  } finally { await f.close() }
})

for (const mode of ['override', 'default'] as const) {
  test(`HarnessRunner 正式 run：来源 ${mode} read-only 在 root/activation 前拒绝 change`, async () => {
    const f = await fixture(mode === 'default' ? 'read-only' : 'workspace-write',
      mode === 'override' ? 'read-only' : undefined)
    try {
      await assert.rejects(f.runner.run(f.input()), (error: any) =>
        /来源.*read-only/.test(error.message) && error.code === 'authorization-required')
      assert.deepEqual(f.counts(), { creates: 0, resumes: 0, starts: 0 })
      assert.equal(f.store.get(f.task.id).rootId, undefined)
    } finally { await f.close() }
  })
}

for (const resume of [false, true]) {
  test(`HarnessRunner ${resume ? '恢复' : '创建'} root setup 写入官方快照，子会话继承显式策略`, async () => {
    const f = await fixture('read-only', 'workspace-write')
    try {
      if (resume) {
        const rootId = 'persisted-root' as SessionId
        const stale = f.sdk.sessions.create(rootId, { meta: { cwd: f.cwd } })
        setSandboxMode(stale, 'danger-full-access')
        f.store.save({ ...f.task, rootId, rootState: 'ready' }, 'test-root')
      }
      f.beforeActivation(() => {
        assert.equal(f.sdk.sandboxPolicy.overrideOf(f.root().session), 'workspace-write')
        assert.equal(f.sdk.sandboxPolicy.resolve({ session: f.root().session }).mode, 'workspace-write')
      })
      await f.runner.run(f.input())
      const child = f.sdk.sessions.get('attempt-0-work' as SessionId)!
      assert.equal(f.sdk.sandboxPolicy.overrideOf(child), 'workspace-write')
      assert.deepEqual(f.counts(), { creates: resume ? 0 : 1, resumes: resume ? 1 : 0, starts: 1 })
    } finally { await f.close() }
  })
}

test('HarnessRunner 缓存 root 也重新核对来源策略：允许后切换只读不再派发', async () => {
  const f = await fixture('workspace-write', 'workspace-write')
  try {
    await f.runner.run(f.input())
    setSandboxMode(f.sourceSession, 'read-only')
    await assert.rejects(f.runner.run(f.input()), /来源.*read-only/)
    assert.equal(f.counts().starts, 1)
  } finally { await f.close() }
})

test('HarnessRunner root setup 等待期间来源改只读，派发前重新拒绝', async () => {
  const f = await fixture('workspace-write', 'workspace-write')
  try {
    f.beforeSetup(() => setSandboxMode(f.sourceSession, 'read-only'))
    await assert.rejects(f.runner.run(f.input()), /来源.*read-only/)
    assert.equal(f.counts().starts, 0)
    assert.equal(f.store.get(f.task.id).rootState, 'ready')
  } finally { await f.close() }
})

test('HarnessRunner 来源只读仍允许直答，root 和 child 保留只读 override', async () => {
  const f = await fixture('workspace-write', 'read-only')
  try {
    await f.runner.run(f.input('answer'))
    assert.equal(f.sdk.sandboxPolicy.overrideOf(f.root().session), 'read-only')
    assert.equal(f.sdk.sandboxPolicy.overrideOf(f.sdk.sessions.get('attempt-0-answer' as SessionId)!), 'read-only')
  } finally { await f.close() }
})

test('真实 SDK 委派：approval 固定 never，不制造 preset 或改变来源 ask', async () => {
  const f = await fixture('workspace-write', 'workspace-write')
  try {
    setApprovalPolicy(f.sourceSession, 'ask')
    assert.deepEqual(captureDelegatedPolicyOverrides(f.source), {
      sandboxMode: 'workspace-write', approvalPolicy: 'never', permissionPreset: undefined,
    })
    await f.runner.run(f.input())
    assert.equal(f.sdk.approval.overrideOf(f.root().session), 'never')
    assert.equal(f.sdk.approval.overrideOf(f.sdk.sessions.get('attempt-0-work' as SessionId)!), 'never')
    assert.equal(f.sdk.approval.overrideOf(f.sourceSession), 'ask')
  } finally { await f.close() }
})

test('HarnessRunner 缺少官方来源 policy 时 change 失败关闭，不靠模型路由放行', async () => {
  const f = await fixture()
  try {
    Object.assign(f.source, { ctx: new Context() })
    await assert.rejects(f.runner.run(f.input()), /来源缺少官方 sandboxPolicy/)
    assert.deepEqual(f.counts(), { creates: 0, resumes: 0, starts: 0 })
  } finally { await f.close() }
})

test('HarnessRunner workspace-write 拒绝来源 scope 的符号链接逃逸', async () => {
  const f = await fixture()
  try {
    symlinkSync(f.copy, join(f.cwd, 'linked'))
    await assert.rejects(f.runner.run({ ...f.input(), scope: ['linked/a.txt'] }), /来源 workspace-write 拒绝范围/)
    assert.deepEqual(f.counts(), { creates: 0, resumes: 0, starts: 0 })
  } finally { await f.close() }
})

for (const extraRoot of [false, true]) {
  test(`HarnessRunner 来源工作目录在 workspaceRoot 外：${extraRoot ? '显式额外根允许' : '无显式授权拒绝'}`, async () => {
    const f = await fixture('workspace-write', undefined, extraRoot)
    try {
      f.store.save({ ...f.task, cwd: f.copy }, 'test-source-cwd')
      if (extraRoot) {
        await f.runner.run(f.input())
        assert.equal(f.counts().starts, 1)
      } else {
        await assert.rejects(f.runner.run(f.input()), /来源 workspace-write 拒绝范围/)
        assert.equal(f.counts().starts, 0)
      }
    } finally { await f.close() }
  })
}

test('HarnessRunner 来源无显式 override 不搬部署默认值、不放行旧 root 的 full-access', async () => {
  const f = await fixture('workspace-write')
  try {
    assert.equal(captureDelegatedPolicyOverrides(f.source).sandboxMode, undefined)
    const rootId = 'stale-full-access' as SessionId
    const root = f.sdk.sessions.create(rootId, { meta: { cwd: f.cwd } })
    setSandboxMode(root, 'danger-full-access')
    f.store.save({ ...f.task, rootId, rootState: 'ready' }, 'test-root')
    await assert.rejects(f.runner.run(f.input()), /来源与执行根策略不一致/)
    assert.equal(f.counts().starts, 0)
  } finally { await f.close() }
})

test('HarnessRunner 派发前最后 await 期间来源策略变化，不派发、不写执行受理日志', async () => {
  const f = await fixture()
  try {
    const control = (f.runner as unknown as { control: { start(): Promise<unknown> } }).control
    const start = control.start.bind(control)
    control.start = async () => {
      const endpoint = await start()
      setSandboxMode(f.sourceSession, 'read-only')
      return endpoint
    }
    await assert.rejects(f.runner.run(f.input()), /来源策略在派发前变化/)
    assert.equal(f.counts().starts, 0)
    assert.equal(existsSync(join(f.store.directory, 'recovery.sqlite')), false)
  } finally { await f.close() }
})
