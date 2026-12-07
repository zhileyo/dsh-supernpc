import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { Store } from '../src/store.ts'
import { Pipeline, type Runner, type PipelineOptions } from '../src/pipeline.ts'
import { gitBase, git } from '../src/workspace.ts'
import { DeliveryJournal, deliveryActionKey } from '../src/delivery.ts'
import type { DeliveryAdapter, DeliveryAction } from '../src/delivery.ts'
import { fixtureContract } from './fixture-contract.ts'

async function fixture() {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'npc-delivery-formal-')))
  const cwd = join(directory, 'source')
  execFileSync('git', ['init', '-q', '--template=', cwd])
  writeFileSync(join(cwd, 'seed.txt'), 'original')
  execFileSync('git', ['add', 'seed.txt'], { cwd })
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-q', '-m', 'seed'], { cwd })
  const store = new Store(join(directory, 'ledger'))
  let modelCalls = 0
  const check = { id: 'check', command: process.execPath, args: ['-e', "require('node:assert').equal(require('node:fs').readFileSync('a.txt','utf8'),'done')"] }
  const runner: Runner = { async run(input) {
    modelCalls++
    if (input.role === 'plan') return { childId: input.attemptId, output: 'plan', structured: fixtureContract(input, {
      kind: 'change', factors: { files: 1, domains: 1, risk: 'none', parallel: false }, scope: ['a.txt'],
      criteria: [{ id: 'a', text: '正文完成' }], checks: [check],
    }) }
    if (input.role === 'work') { writeFileSync(join(input.cwd!, 'a.txt'), 'done'); return { childId: input.attemptId, output: '【回奏】已完成' } }
    return { childId: input.attemptId, output: 'review', structured: {
      version: input.version, intent: 'change', coversOriginal: true, criteriaVersion: 1, verdict: 'pass', body: '独立核验',
      items: [{ id: 'a', passed: true, evidence: [`artifact:${input.version}`, 'check:check'] }], reasons: [],
    } }
  } }
  const task = store.intake({ source: 's:delivery', sessionId: 's', text: '修改正文', cwd })
  await new Pipeline(store, runner, { allowedChecks: [check] }).run(task.id)
  const done = store.get(task.id)
  assert.equal(done.status, 'delivered', done.stopReason)
  const artifact = done.artifacts.at(-1)!
  const grant = (action: DeliveryAction) => ({ ...action, taskId: task.id, artifactHash: artifact.hash })
  const configure = (delivery: PipelineOptions['delivery']) => {
    store.save({ ...store.get(task.id), status: 'stopped', phase: 'report', delivery: undefined, notification: undefined }, 'fixture-external-request')
    return new Pipeline(store, runner, { allowedChecks: [check], delivery })
  }
  return { store, task, artifact, grant, configure, cwd, done,
    get modelCalls() { return modelCalls },
    cleanup() { store.close(); rmSync(directory, { recursive: true, force: true }) },
  }
}

test('必需交付失败保留质量成果，不能 delivered 或发送通知', async () => {
  const f = await fixture()
  const action = f.grant({ kind: 'deploy', target: 'test-env', authorizationId: 'auth', required: true })
  let executed = 0
  const adapter: DeliveryAdapter = {
    async execute(c) { executed++; return { key: c.key, status: 'failed', evidence: 'actual deploy failed' } },
    async reconcile() { throw new Error('terminal failure must not reconcile') },
  }
  try {
    const pipeline = f.configure({ config: { authorizations: [action], adapters: { deploy: adapter } }, requests: [action] })
    await pipeline.resume(f.task.id)
    const final = f.store.get(f.task.id)
    assert.equal(final.status, 'stopped')
    assert.equal(final.phase, 'report')
    assert.equal(final.notification, undefined)
    assert.equal(final.activeDelivery, undefined)
    assert.equal(final.externalDelivery?.status, 'stopped')
    assert.equal(final.artifacts.at(-1)?.hash, f.artifact.hash)
    assert.equal(f.modelCalls, 3)
    await pipeline.resume(final.id)
    assert.equal(executed, 1, '终态失败不重复副作用')
  } finally { f.cleanup() }
})

test('交付未知保留租约并锁裁变；续办只查同 key 后完成，不重做模型或提交', async () => {
  const f = await fixture()
  const action = f.grant({ kind: 'deploy', target: 'test-env', authorizationId: 'auth', required: true })
  let executed = 0, reconciled = 0, key = ''
  const adapter: DeliveryAdapter = {
    async execute(c) { executed++; key = c.key; throw new Error('response lost after deployment') },
    async reconcile(c) { reconciled++; assert.equal(c.key, key); return { key: c.key, status: 'succeeded', evidence: 'deployment record', externalId: 'release-1' } },
  }
  try {
    const pipeline = f.configure({ config: { authorizations: [action], adapters: { deploy: adapter } }, requests: [action] })
    await pipeline.resume(f.task.id)
    const stopped = f.store.get(f.task.id)
    assert.equal(stopped.status, 'stopped')
    assert.ok(stopped.activeDelivery)
    assert.ok(stopped.workspaceLease)
    assert.throws(() => pipeline.updateCriteria(stopped.id, stopped.plan!.criteria, 'changed'), /在途/)
    await pipeline.resume(stopped.id)
    const final = f.store.get(stopped.id)
    assert.equal(final.status, 'delivered', final.stopReason)
    assert.equal(final.activeDelivery, undefined)
    assert.equal(final.workspaceLease, undefined)
    assert.equal(final.notification?.state, 'pending')
    assert.equal(executed, 1)
    assert.equal(reconciled, 1)
    assert.equal(f.modelCalls, 3)
  } finally { f.cleanup() }
})

test('精确授权缺失或 required 请求被省略均阻止外部动作', async () => {
  const f = await fixture()
  const action = f.grant({ kind: 'deploy', target: 'test-env', authorizationId: 'auth', required: true })
  let executed = 0
  const adapter: DeliveryAdapter = { async execute(c) { executed++; return { key: c.key, status: 'succeeded', evidence: 'record', externalId: 'v1' } },
    async reconcile() { throw new Error('no invocation') } }
  try {
    const pipeline = f.configure({ config: { authorizations: [action], adapters: { deploy: adapter } }, requests: [] })
    await pipeline.resume(f.task.id)
    assert.equal(f.store.get(f.task.id).status, 'stopped')
    assert.equal(executed, 0)
    assert.equal(f.store.get(f.task.id).externalDelivery?.actions[0]?.state, 'unauthorized')
  } finally { f.cleanup() }
})

test('内建授权提交在独立交付副本完成，不改变来源与施工 HEAD；收口失败后不重复提交', async () => {
  const f = await fixture()
  const action = f.grant({ kind: 'commit', target: 'local-artifact', authorizationId: 'auth-commit', required: true })
  const sourceHead = await gitBase(f.cwd), workHead = await gitBase(f.done.workspace!.cwd)
  const save = f.store.save.bind(f.store)
  let fail = true
  f.store.save = (task, event, detail) => {
    if (event === 'delivered' && fail) { fail = false; throw new Error('report save failed') }
    return save(task, event, detail)
  }
  try {
    const pipeline = f.configure({ config: { authorizations: [action] }, requests: [action],
      gitAuthor: { name: 'NPC Test', email: 'npc-test@example.invalid' } })
    await pipeline.resume(f.task.id)
    const stopped = f.store.get(f.task.id)
    assert.equal(stopped.status, 'stopped', stopped.stopReason)
    const commit = stopped.externalDelivery?.actions[0]?.outcome?.externalId
    assert.match(commit!, /^[a-f0-9]{40,64}$/)
    assert.equal(await gitBase(f.cwd), sourceHead)
    assert.equal(await gitBase(f.done.workspace!.cwd), workHead)
    await pipeline.resume(f.task.id)
    const final = f.store.get(f.task.id)
    assert.equal(final.status, 'delivered', final.stopReason)
    assert.equal(final.delivery?.manifest?.commit.id, commit)
    assert.equal(final.delivery?.manifest?.commit.status, 'completed')
    assert.match(final.delivery!.report, new RegExp(commit!))
    assert.equal(f.modelCalls, 3)
  } finally { f.cleanup() }
})

test('外部动作过程中撤旨，精确对账只记录已发生结果，不重派或复活取消任务', async () => {
  const f = await fixture()
  const action = f.grant({ kind: 'deploy', target: 'test-env', authorizationId: 'auth', required: true })
  let pipeline: Pipeline, executed = 0, reconciled = 0
  const adapter: DeliveryAdapter = {
    async execute(c) {
      executed++
      await pipeline.stop(f.task.id, true)
      return { key: c.key, status: 'succeeded', evidence: 'deploy completed before stop', externalId: 'release-1' }
    },
    async reconcile(c) { reconciled++; return { key: c.key, status: 'succeeded',
      evidence: 'exact deployment queried after cancellation', externalId: 'release-1' } },
  }
  try {
    pipeline = f.configure({ config: { authorizations: [action], adapters: { deploy: adapter } }, requests: [action] })
    await pipeline.resume(f.task.id)
    assert.equal(f.store.get(f.task.id).status, 'cancelled')
    assert.ok(f.store.get(f.task.id).activeDelivery)
    assert.equal(new DeliveryJournal(f.store.directory).read(deliveryActionKey(action))?.state, 'intent',
      '取消后的晚到成功不可信，必须按原动作身份查询')
    await pipeline.reconcile(f.task.id)
    const final = f.store.get(f.task.id)
    assert.equal(final.status, 'cancelled')
    assert.equal(final.activeDelivery, undefined)
    assert.equal(final.workspaceLease, undefined)
    assert.equal(final.notification, undefined)
    assert.equal(final.externalDelivery?.actions[0]?.state, 'succeeded')
    assert.equal(executed, 1)
    assert.equal(reconciled, 1)
  } finally { f.cleanup() }
})

test('宿主异步授权回调内撤旨，回调返回后不得首次派发外部动作', async () => {
  const f = await fixture()
  const action = f.grant({ kind: 'deploy', target: 'test-env', authorizationId: 'auth', required: true })
  let pipeline: Pipeline, executed = 0, cancelled = false
  const adapter: DeliveryAdapter = {
    async execute(c) { executed++; return { key: c.key, status: 'succeeded', evidence: 'record', externalId: 'v1' } },
    async reconcile() { throw new Error('never dispatched') },
  }
  try {
    pipeline = f.configure({ config: { authorizations: [action], adapters: { deploy: adapter },
      beforeAction: async () => { if (!cancelled) { cancelled = true; await pipeline.stop(f.task.id, true) } } }, requests: [action] })
    await pipeline.resume(f.task.id)
    assert.equal(executed, 0)
    assert.equal(f.store.get(f.task.id).status, 'cancelled')
    await pipeline.reconcile(f.task.id)
    assert.equal(executed, 0)
    assert.equal(f.store.get(f.task.id).activeDelivery, undefined)
  } finally { f.cleanup() }
})

test('缓存提交成功后交付副本 HEAD 被移动，续办只核对并停办，不复用假凭据', async () => {
  const f = await fixture()
  const action = f.grant({ kind: 'commit', target: 'local-artifact', authorizationId: 'auth', required: true })
  const save = f.store.save.bind(f.store)
  let fail = true
  f.store.save = (task, event, detail) => {
    if (event === 'delivered' && fail) { fail = false; throw new Error('report save failed') }
    return save(task, event, detail)
  }
  try {
    const pipeline = f.configure({ config: { authorizations: [action] }, requests: [action],
      gitAuthor: { name: 'NPC Test', email: 'npc-test@example.invalid' } })
    await pipeline.resume(f.task.id)
    const stopped = f.store.get(f.task.id)
    const key = stopped.externalDelivery!.actions[0]!.key
    const journal = new DeliveryJournal(f.store.directory)
    const replica = journal.readReplica(key)!
    await git(replica.cwd!, ['update-ref', 'HEAD', f.done.workspace!.base!])
    await pipeline.resume(f.task.id)
    const final = f.store.get(f.task.id)
    assert.equal(final.status, 'stopped')
    assert.ok(final.activeDelivery)
    assert.ok(final.workspaceLease)
    assert.match(final.stopReason!, /缓存提交/)
    assert.equal(journal.read(key)?.state, 'succeeded', '不洗掉原成功日志或重做提交')
    assert.equal(f.modelCalls, 3)
  } finally { f.cleanup() }
})

test('外部精确对账覆盖租约释放全过程，与续办互斥', async () => {
  const f = await fixture()
  const action = f.grant({ kind: 'deploy', target: 'test-env', authorizationId: 'auth', required: true })
  let ready!: () => void, finish!: () => void
  const entered = new Promise<void>(resolve => { ready = resolve })
  const pending = new Promise<void>(resolve => { finish = resolve })
  const adapter: DeliveryAdapter = {
    async execute() { throw new Error('lost') },
    async reconcile(c) { ready(); await pending; return { key: c.key, status: 'succeeded', evidence: 'record', externalId: 'v1' } },
  }
  try {
    const pipeline = f.configure({ config: { authorizations: [action], adapters: { deploy: adapter } }, requests: [action] })
    await pipeline.resume(f.task.id)
    const reconciliation = pipeline.reconcile(f.task.id)
    await entered
    assert.throws(() => pipeline.resume(f.task.id), /对账/)
    await assert.rejects(pipeline.run(f.task.id), /对账/)
    finish()
    await reconciliation
    assert.equal(f.store.get(f.task.id).status, 'stopped')
    assert.equal(f.store.get(f.task.id).workspaceLease, undefined)
    await pipeline.resume(f.task.id)
    assert.equal(f.store.get(f.task.id).status, 'delivered')
  } finally { finish?.(); f.cleanup() }
})
