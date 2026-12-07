import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fixture, fileWorkspace } from './files-fixture.ts'
import { Store } from '../src/store.ts'
import { Pipeline } from '../src/pipeline.ts'
import { capture } from '../src/evidence.ts'
import { claimWorkspace } from '../src/workspace.ts'
import { compensateFailure } from '../src/compensation.ts'
import { beforeFinalDelivery } from '../src/delivery-integration.ts'
import { DeliveryJournal } from '../src/delivery.ts'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { fixtureContract } from './fixture-contract.ts'
import type { RunInput, Runner } from '../src/pipeline.ts'
import { scopedFile } from '../src/scoped-files.ts'

function flowFixture(authorize = true) {
  const f = fixture()
  const store = new Store(join(f.root, 'data'))
  const task = store.intake({ source: 's:m', sessionId: 's', text: '修改 a.txt 内容', cwd: f.source })
  const calls: RunInput[] = []
  let authorizations = 0
  const spec = { id: 'c1', command: process.execPath,
    args: ['-e', "require('node:assert').equal(require('node:fs').readFileSync('a.txt','utf8'),'edited')"] }
  const runner: Runner = {
    writeEvidence: true,
    ...(authorize ? { async authorizeWorkspace() { authorizations++; return () => {} } } : {}),
    async run(input) {
      calls.push(input)
      let structured: unknown
      if (input.role === 'plan') structured = fixtureContract(input, {
        kind: 'change', factors: { files: 1, domains: 1, risk: 'none', parallel: false }, scope: ['a.txt'],
        criteria: [{ id: 'ac1', text: '写入 edited' }], checks: [spec],
      })
      if (input.role === 'work') {
        const sha = (s: string) => createHash('sha256').update(s).digest('hex')
        const old = await scopedFile({ cwd: input.cwd!, path: 'a.txt', scope: input.scope, action: 'read', signal: input.signal })
        const result = await scopedFile({ cwd: input.cwd!, path: 'a.txt', scope: input.scope, action: 'write',
          content: 'edited', expectedHash: sha(old.content!), expectedMode: old.mode, signal: input.signal })
        const current = store.get(task.id)
        store.save({ ...current, writes: [...current.writes ?? [], {
          id: input.attemptId, attemptId: input.attemptId, path: 'a.txt', state: 'written', at: new Date().toISOString(),
          beforeContent: old.content, beforeHash: sha(old.content!), beforeMode: old.mode,
          afterHash: sha(result.content!), afterMode: result.mode,
        }] }, 'written')
      }
      if (input.role === 'review') {
        await input.requestReviewVerification!('c1', input.signal)
        structured = { version: input.version, body: '独立核对正文与实际复跑', intent: 'change',
          coversOriginal: true, criteriaVersion: 1, verdict: 'pass', reasons: [],
          items: [{ id: 'ac1', passed: true, evidence: [`artifact:${input.version}`, 'check:c1'] }] }
      }
      const result = { childId: input.attemptId, output: input.role === 'work'
        ? '【施工方案】\n做什么：修改正文\n如何验证：实际复跑\nDONE：退出码0\n【回奏】\n完成' : '正文',
        structured, stopReason: 'completed' }
      input.onAccepted({ childId: input.attemptId })
      input.onOutput(result)
      input.onTerminated!()
      return result
    },
  }
  const pipeline = new Pipeline(store, runner, { allowedChecks: [spec], fileLeaseRoot: f.leases })
  return { ...f, task, store, calls, pipeline, runner, authorizations: () => authorizations }
}

test('普通目录端到端授权复制、沙箱 CAS、刑部验收及正文交付，重启保留证据', async () => {
  const f = flowFixture()
  try {
    await f.pipeline.run(f.task.id)
    const result = f.store.get(f.task.id)
    assert.equal(result.status, 'delivered', result.stopReason)
    assert.equal(result.workspace?.mode, 'files')
    assert.equal(result.workspaceAttributed, true)
    assert.equal(result.workspaceLease, undefined)
    assert.equal(f.authorizations(), 1)
    assert.deepEqual(f.calls.map(c => c.role), ['plan', 'work', 'review'])
    assert.equal(result.checks.filter(c => c.purpose === 'review').length, 1)
    assert.equal(result.checks.length, 1)
    assert.match(result.delivery!.report, /文件模式|Git 提交不适用/)
    assert.equal(readFileSync(join(f.source, 'a.txt'), 'utf8'), 'original')
    f.store.close()
    const reopened = new Store(join(f.root, 'data'))
    try { assert.equal(reopened.get(f.task.id).artifacts[0]!.hash, result.artifacts[0]!.hash) } finally { reopened.close() }
  } finally { f.store.close() }
})

test('来源完整复制授权缺失时不分配施工副本、不调用 work', async () => {
  const f = flowFixture(false)
  try {
    await f.pipeline.run(f.task.id)
    const result = f.store.get(f.task.id)
    assert.equal(result.status, 'stopped')
    assert.equal(result.stop?.code, 'capability-unavailable')
    assert.equal(result.workspace, undefined)
    assert.equal(f.calls.some(c => c.role === 'work'), false)
  } finally { f.store.close() }
})

test('来源授权复核失败不复制、不施工，reserved 不能当 ready 恢复', async () => {
  const f = flowFixture()
  let checks = 0
  f.runner.authorizeWorkspace = async () => () => {
    if (++checks > 1) throw new Error('来源策略已撤销')
  }
  try {
    await f.pipeline.run(f.task.id)
    const result = f.store.get(f.task.id)
    assert.equal(result.status, 'stopped')
    assert.equal(result.workspace?.state, 'reserved')
    assert.equal(f.calls.some(c => c.role === 'work'), false)
  } finally { f.store.close() }
})

test('文件失败补偿按连续正文链恢复，重启不猜基线或终止', async () => {
  const f = fixture()
  const store = new Store(join(f.root, 'data'))
  try {
    const initial = store.intake({ source: 'source', sessionId: 's', text: 'edit', cwd: f.source })
    const workspace = await fileWorkspace(f, initial.id)
    const lease = await claimWorkspace(f.source, initial.id, 'token', { fileLeaseRoot: f.leases })
    const before = await capture(workspace.cwd, undefined, 'failed')
    writeFileSync(join(workspace.cwd, 'a.txt'), 'failed')
    const sha = (s: string) => createHash('sha256').update(s).digest('hex')
    store.save({ ...initial, status: 'stopped', workspace, workspaceLease: lease, workspaceToken: 'token',
      plan: { kind: 'change', factors: {}, scope: ['a.txt'], criteria: [], checks: [], budget: 1 },
      attempts: [{ id: 'failed', role: 'work', round: 1, input: '', startAt: new Date().toISOString(),
        endAt: new Date().toISOString(), state: 'settled', termination: 'confirmed', error: 'failed',
        cwd: workspace.cwd, beforeSnapshot: before }],
      writes: [{ id: 'w', attemptId: 'failed', path: 'a.txt', at: new Date().toISOString(), state: 'written',
        beforeContent: 'original', beforeHash: sha('original'), beforeMode: 0o644, afterHash: sha('failed'), afterMode: 0o644 }],
    }, 'fixture')
    const first = await compensateFailure(store, initial.id, async () => { throw new Error('interrupted') })
    assert.equal(first.compensation?.state, 'unknown')
    store.close()
    const reopened = new Store(join(f.root, 'data'))
    try {
      const pipeline = new Pipeline(reopened, { writeEvidence: true, async run() { throw new Error('no dispatch') } }, { allowedChecks: [] })
      const result = await pipeline.reconcile(initial.id)
      assert.equal(result.compensation?.state, 'completed')
      assert.equal(result.workspaceLease, undefined)
      assert.equal(readFileSync(join(workspace.cwd, 'a.txt'), 'utf8'), 'original')
      assert.equal(readFileSync(join(f.source, 'a.txt'), 'utf8'), 'original')
    } finally { reopened.close() }
  } finally { store.close() }
})

test('非 Git 交付即使配置任意 commit adapter 仍拒绝，adapter 不执行', async () => {
  const f = fixture()
  let calls = 0
  await assert.rejects(beforeFinalDelivery({ taskId: 't', artifactHash: 'a'.repeat(64), version: 'v', workspaceMode: 'files',
    actions: [{ kind: 'commit', target: 'target', authorizationId: 'a', required: true }] },
  { journal: new DeliveryJournal(join(f.root, 'delivery')), config: { adapters: { commit: {
    async execute(c) { calls++; return { key: c.key, status: 'succeeded', evidence: 'bad' } },
    async reconcile(c) { calls++; return { key: c.key, status: 'succeeded', evidence: 'bad' } },
  } } }, async verify() {}, async persist() {} }), /Git|文件/)
  assert.equal(calls, 0)
})

test('失败新增正文恢复后残留未登记目录，补偿不得完成或释放租约', async () => {
  const f = flowFixture()
  f.runner.run = async input => {
    if (input.role !== 'work') throw new Error('test requires explicit plan')
    const sha = (s: string) => createHash('sha256').update(s).digest('hex')
    const result = await scopedFile({ cwd: input.cwd!, path: 'docs/new.txt', scope: input.scope, action: 'write',
      content: 'new', expectedHash: null, signal: input.signal })
    const current = f.store.get(input.taskId)
    f.store.save({ ...current, writes: [{ id: 'w', attemptId: input.attemptId, at: new Date().toISOString(),
      path: 'docs/new.txt', state: 'written', beforeContent: null, beforeHash: null,
      afterHash: sha('new'), afterMode: result.mode }] }, 'written')
    input.onTerminated!()
    throw new Error('failed')
  }
  const plan = fixtureContract(f.task.text, {
    kind: 'change', factors: { files: 1, domains: 1, risk: 'none', parallel: false }, scope: ['docs/new.txt'],
    criteria: [{ id: 'ac1', text: '新正文' }], checks: [{ id: 'c1', command: process.execPath, args: ['-e', "console.log('trusted')"] }],
  })
  f.store.save({ ...f.task, plan }, 'plan')
  const pipeline = new Pipeline(f.store, f.runner, { allowedChecks: plan.checks, fileLeaseRoot: f.leases })
  try {
    await pipeline.run(f.task.id)
    const task = f.store.get(f.task.id)
    assert.equal(task.compensation?.state, 'blocked', task.stopReason)
    assert.equal(task.workspaceAttributed, false)
    assert.ok(task.workspaceLease)
  } finally { f.store.close() }
})
