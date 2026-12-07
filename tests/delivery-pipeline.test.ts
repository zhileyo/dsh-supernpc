import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { DeliveryJournal, type DeliveryAdapter, type ExternalDeliveryManifest } from '../src/delivery.ts'
import { beforeFinalDelivery, createIsolatedGitCommitAdapter } from '../src/delivery-integration.ts'
import { capture } from '../src/evidence.ts'
import { createTaskWorkspace, assertTaskWorkspace, gitBase } from '../src/workspace.ts'

const hash = 'a'.repeat(64)
const action = { kind: 'deploy' as const, target: 'service', required: true, authorizationId: 'admin-1' }
const input = { taskId: 'task-1', version: 'artifact-1', artifactHash: hash, actions: [action] }
function fixture() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'npc-delivery-pipeline-')))
  return { journal: new DeliveryJournal(dir), close() { rmSync(dir, { recursive: true, force: true }) } }
}

test('最终交付前先持久请求，每动作及最终放行前重新核验，持久 manifest 后才放行', async () => {
  const f = fixture()
  const calls: string[] = []
  try {
    const adapter: DeliveryAdapter = {
      async execute(c) {
        calls.push('execute')
        assert.equal(f.journal.readRun(input.taskId, hash)!.version, input.version)
        return { key: c.key, status: 'succeeded', evidence: '真实发布凭据', externalId: 'release-1' }
      },
      async reconcile() { throw new Error('禁止重复调用') },
    }
    const options = {
      journal: f.journal,
      config: { authorizations: [{ taskId: input.taskId, artifactHash: hash, ...action }], adapters: { deploy: adapter } },
      async verify() { calls.push('verify') },
      async persist(manifest: ExternalDeliveryManifest) {
        calls.push('persist')
        assert.deepEqual(f.journal.readRun(input.taskId, hash)!.manifest, manifest)
      },
    }
    const result = await beforeFinalDelivery(input, options)
    assert.equal(result.canDeliver, true)
    assert.deepEqual(calls, ['verify', 'verify', 'verify', 'execute', 'verify', 'persist'])
    calls.length = 0
    assert.equal((await beforeFinalDelivery(input, options)).canDeliver, true)
    assert.deepEqual(calls, ['verify', 'verify', 'verify', 'verify', 'persist'])
    await assert.rejects(beforeFinalDelivery({ ...input, actions: [] }, options), /合同冲突/)
    await assert.rejects(beforeFinalDelivery({ ...input, version: 'artifact-2' }, options), /合同冲突/)
  } finally { f.close() }
})

test('required 失败持久停办，optional 失败可仅文件交付，任务保存失败绝不放行', async () => {
  for (const required of [true, false]) {
    const f = fixture()
    try {
      const a = { ...action, required }
      const adapter: DeliveryAdapter = {
        async execute(c) { return { key: c.key, status: 'failed', evidence: '明确失败' } },
        async reconcile() { throw new Error('不能重做') },
      }
      const config = { authorizations: [{ taskId: input.taskId, artifactHash: hash, ...a }], adapters: { deploy: adapter } }
      let saved: ExternalDeliveryManifest | undefined
      const options = { journal: f.journal, config, async verify() {}, async persist(m: ExternalDeliveryManifest) { saved = m } }
      const result = await beforeFinalDelivery({ ...input, actions: [a] }, options)
      assert.equal(result.canDeliver, !required)
      assert.equal(saved!.status, required ? 'stopped' : 'files-only')
      await assert.rejects(beforeFinalDelivery({ ...input, actions: [a] }, {
        ...options, async persist() { throw new Error('任务 CAS 失败') },
      }), /CAS/)
    } finally { f.close() }
  }
})

test('manifest 落盘失败后重新进入仅消费精确动作结果；intent 落盘失败不执行', async () => {
  const f = fixture()
  let executes = 0, persists = 0
  try {
    const adapter: DeliveryAdapter = {
      async execute(c) { executes++; return { key: c.key, status: 'succeeded', evidence: '发布', externalId: 'r1' } },
      async reconcile() { throw new Error('已有结果不得调用') },
    }
    const options = { journal: f.journal,
      config: { authorizations: [{ taskId: input.taskId, artifactHash: hash, ...action }], adapters: { deploy: adapter } },
      async verify() {}, async persist() { persists++ } }
    const db = new DatabaseSync(f.journal.path)
    db.exec("CREATE TRIGGER fail_plan BEFORE INSERT ON delivery_runs BEGIN SELECT RAISE(FAIL,'plan fault'); END")
    await assert.rejects(beforeFinalDelivery(input, options), /plan fault/)
    assert.equal(executes, 0)
    db.exec('DROP TRIGGER fail_plan')
    db.exec("CREATE TRIGGER fail_manifest BEFORE UPDATE ON delivery_runs BEGIN SELECT RAISE(FAIL,'manifest fault'); END")
    await assert.rejects(beforeFinalDelivery(input, options), /manifest fault/)
    assert.equal(executes, 1)
    assert.equal(persists, 0)
    db.exec('DROP TRIGGER fail_manifest')
    assert.equal((await beforeFinalDelivery(input, options)).canDeliver, true)
    assert.equal(executes, 1)
    db.close()
  } finally { f.close() }
})

test('质量/现场护栏失败或 abort 不得执行；动作间现场变化停办', async () => {
  const f = fixture()
  let executes = 0
  let valid = true
  try {
    const deploy: DeliveryAdapter = {
      async execute(c) { executes++; valid = false; return { key: c.key, status: 'succeeded', evidence: '发布', externalId: 'r1' } },
      async reconcile() { throw new Error('不能重做') },
    }
    const health = { ...action, kind: 'health' as const, authorizationId: 'health-1' }
    const options = { journal: f.journal,
      config: { authorizations: [action, health].map(a => ({ taskId: input.taskId, artifactHash: hash, ...a })),
        adapters: { deploy, health: deploy } },
      async verify() { throw new Error('成果变化') }, async persist() {} }
    await assert.rejects(beforeFinalDelivery({ ...input, actions: [action, health] }, options), /成果变化/)
    assert.equal(executes, 0)
    await assert.rejects(beforeFinalDelivery({ ...input, actions: [action, health] }, {
      ...options, async verify() { if (!valid) throw new Error('成果变化') },
    }), /成果变化/)
    assert.equal(executes, 1)
    await assert.rejects(beforeFinalDelivery({ ...input, actions: [action, health] }, {
      ...options, signal: AbortSignal.abort(), async verify() {},
    }), /abort/i)
    assert.equal(executes, 1)
  } finally { f.close() }
})

test('正式接入提交到持久交付副本；unknown 恢复回 report，原 owner/HEAD/hash 不变', async () => {
  const f = fixture()
  const root = join(f.journal.path, '..')
  const source = join(root, 'source'), work = join(root, 'work', 'repo')
  const git = (cwd: string, args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
  try {
    mkdirSync(source)
    git(source, ['init', '-q'])
    writeFileSync(join(source, 'file.txt'), 'before\n')
    git(source, ['add', '.'])
    git(source, ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'initial'])
    mkdirSync(join(root, 'work'))
    const workspace = await createTaskWorkspace({ source, cwd: work, taskId: input.taskId,
      token: 'work-token', base: await gitBase(source), state: 'reserved' })
    const owner = readFileSync(join(root, 'work', 'owner.json'), 'utf8')
    writeFileSync(join(work, 'file.txt'), 'after\n')
    const artifact = await capture(work, ['file.txt'], 'attempt-1')
    const target = join(root, 'delivery')
    const a = { ...action, kind: 'commit' as const, target }
    const adapter = createIsolatedGitCommitAdapter({ journal: f.journal, taskId: input.taskId,
      artifactHash: artifact.hash, workspaceCwd: work, sourceCwd: source, root: target, target,
      paths: ['file.txt'], author: { name: 'Test', email: 'test@example.invalid' } })
    const options = { journal: f.journal,
      config: { authorizations: [{ taskId: input.taskId, artifactHash: artifact.hash, ...a }], adapters: { commit: adapter } },
      async verify() {
        await assertTaskWorkspace(workspace)
        assert.equal((await capture(work, ['file.txt'], 'verify')).hash, artifact.hash)
      }, async persist() {} }
    const req = { ...input, artifactHash: artifact.hash, actions: [a] }
    const db = new DatabaseSync(f.journal.path)
    db.exec("CREATE TRIGGER fail_result BEFORE UPDATE ON delivery_actions BEGIN SELECT RAISE(FAIL,'result fault'); END")
    assert.equal((await beforeFinalDelivery(req, options)).canDeliver, false)
    await assertTaskWorkspace(workspace)
    db.exec('DROP TRIGGER fail_result')
    const resumed = await beforeFinalDelivery(req, options)
    assert.equal(resumed.canDeliver, true)
    const key = resumed.manifest.actions[0]!.key
    const replica = f.journal.readReplica(key)!
    assert.equal(replica.state, 'ready')
    assert.equal(git(replica.cwd!, ['rev-list', '--count', 'HEAD']), '2')
    assert.equal(git(replica.cwd!, ['rev-parse', 'HEAD']), resumed.manifest.actions[0]!.outcome!.externalId)
    assert.equal(readFileSync(join(root, 'work', 'owner.json'), 'utf8'), owner)
    assert.equal(readFileSync(join(source, 'file.txt'), 'utf8'), 'before\n')
    await assertTaskWorkspace(workspace)
    assert.equal((await capture(work, ['file.txt'], 'after')).hash, artifact.hash)
    // fetch 验证副本之前也须拒绝源施工仓的 upload-pack 执行配置。
    git(work, ['config', 'uploadpack.packObjectsHook', 'false'])
    const unsafeAction = { ...a, target: join(root, 'unsafe-delivery') }
    const unsafeAdapter = createIsolatedGitCommitAdapter({ journal: f.journal, taskId: 'unsafe-task',
      artifactHash: artifact.hash, workspaceCwd: work, sourceCwd: source, root: unsafeAction.target,
      target: unsafeAction.target, paths: ['file.txt'], author: { name: 'Test', email: 'test@example.invalid' } })
    const unsafe = await beforeFinalDelivery({ ...req, actions: [unsafeAction], taskId: 'unsafe-task' }, {
      ...options, config: { authorizations: [{ taskId: 'unsafe-task', artifactHash: artifact.hash, ...unsafeAction }],
        adapters: { commit: unsafeAdapter } },
    })
    assert.equal(unsafe.canDeliver, false)
    assert.equal(f.journal.readReplica(unsafe.manifest.actions[0]!.key), undefined)
    db.close()
  } finally { f.close() }
})

test('空仓交付副本创建中断只保留 reserved，恢复不新建；正常空仓可根提交', async () => {
  for (const fault of [false, true]) {
    const f = fixture()
    const home = join(f.journal.path, '..'), source = join(home, 'source'), work = join(home, 'work'), root = join(home, 'delivery')
    const git = (cwd: string, args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
    try {
      mkdirSync(source); mkdirSync(work)
      git(source, ['init', '-q']); git(work, ['init', '-q'])
      writeFileSync(join(work, 'file.txt'), 'root\n')
      const snapshot = await capture(work, ['file.txt'], 'test')
      const a = { ...action, kind: 'commit' as const, target: root }
      const adapter = createIsolatedGitCommitAdapter({ journal: f.journal, taskId: input.taskId,
        artifactHash: snapshot.hash, workspaceCwd: work, sourceCwd: source, root, target: root, paths: ['file.txt'],
        author: { name: 'Test', email: 'test@example.invalid' } })
      const options = { journal: f.journal,
        config: { authorizations: [{ taskId: input.taskId, artifactHash: snapshot.hash, ...a }], adapters: { commit: adapter } },
        async verify() { assert.equal(await gitBase(work), null); assert.equal((await capture(work, ['file.txt'], 'verify')).hash, snapshot.hash) },
        async persist() {} }
      const db = new DatabaseSync(f.journal.path)
      if (fault) db.exec("CREATE TRIGGER fail_ready BEFORE UPDATE ON delivery_replicas BEGIN SELECT RAISE(FAIL,'ready fault'); END")
      const req = { ...input, artifactHash: snapshot.hash, actions: [a] }
      const first = await beforeFinalDelivery(req, options)
      assert.equal(first.canDeliver, !fault, JSON.stringify(first.manifest))
      const key = first.manifest.actions[0]!.key
      if (fault) {
        db.exec('DROP TRIGGER fail_ready')
        const result = await beforeFinalDelivery(req, options)
        assert.equal(result.canDeliver, false)
        assert.match(result.manifest.actions[0]!.outcome!.evidence, /reserved/)
        assert.equal(f.journal.readReplica(key)!.state, 'reserved')
      } else {
        const id = first.manifest.actions[0]!.outcome!.externalId!
        assert.equal(git(f.journal.readReplica(key)!.cwd!, ['rev-list', '--count', 'HEAD']), '1')
        assert.equal(git(f.journal.readReplica(key)!.cwd!, ['show', `${id}:file.txt`]), 'root')
        assert.equal((await beforeFinalDelivery(req, options)).canDeliver, true)
      }
      assert.equal(await gitBase(work), null)
      assert.equal(await gitBase(source), null)
      db.close()
    } finally { f.close() }
  }
})

test('reconcileOnly 不派发尚无 intent 的动作；仅存 manifest 供取消/停办租约核对', async () => {
  const f = fixture()
  let executions = 0, saved = 0
  try {
    const adapter: DeliveryAdapter = {
      async execute(c) { executions++; return { key: c.key, status: 'succeeded', evidence: '发布', externalId: 'r1' } },
      async reconcile() { throw new Error('尚无 intent，不应对账') },
    }
    const result = await beforeFinalDelivery(input, { journal: f.journal, reconcileOnly: true,
      config: { authorizations: [{ taskId: input.taskId, artifactHash: hash, ...action }], adapters: { deploy: adapter } },
      async verify() {}, async persist() { saved++ } })
    assert.equal(executions, 0)
    assert.equal(saved, 1)
    assert.equal(result.manifest.actions[0]!.state, 'skipped')
    assert.equal(f.journal.read(result.manifest.actions[0]!.key), undefined)
  } finally { f.close() }
})
