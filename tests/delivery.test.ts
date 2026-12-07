import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync, chmodSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import { capture } from '../src/evidence.ts'
import {
  DeliveryCoordinator, DeliveryJournal, deliveryActionKey, createGitCommitAdapter,
  type DeliveryAction, type DeliveryAdapter, type DeliveryOutcome, type DeliveryRequest,
} from '../src/delivery.ts'

const artifactHash = 'a'.repeat(64)
const action = (kind: DeliveryAction['kind'] = 'deploy', required = true): DeliveryAction => ({
  kind, target: 'test-service', authorizationId: `grant-${kind}`, required,
})
const request = (actions = [action()]): DeliveryRequest => ({ taskId: 'task-1', artifactHash, actions })
const grant = (a: DeliveryAction) => ({ taskId: 'task-1', artifactHash, ...a })
const receipt = (key: string, status: DeliveryOutcome['status'] = 'succeeded'): DeliveryOutcome => ({
  key, status, evidence: '测试 adapter 的精确动作凭据', externalId: 'release-1',
  health: { target: 'test-service', artifactHash, deploymentId: 'release-1' },
})
function fixture() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'npc-delivery-')))
  const journal = new DeliveryJournal(dir)
  return { dir, journal, close() { rmSync(dir, { recursive: true, force: true }) } }
}

test('默认无授权，模型请求不能自行赋权，manifest 保留文件交付', async () => {
  const f = fixture()
  let calls = 0
  try {
    const adapter: DeliveryAdapter = { execute: async c => { calls++; return receipt(c.key) }, reconcile: async c => receipt(c.key) }
    const result = await new DeliveryCoordinator(f.journal, { adapters: { deploy: adapter } }).run(request([action('deploy', false)]))
    assert.equal(calls, 0)
    assert.equal(result.actions[0]!.state, 'unauthorized')
    assert.equal(result.fileDelivery, 'preserved')
    assert.equal(result.status, 'files-only')
    assert.equal(f.journal.read(deliveryActionKey(grant(action('deploy', false)))), undefined)
  } finally { f.close() }
})

test('授权六个字段任一不匹配均拒绝，不降级 required，不接受模型 authorization 数组', async () => {
  const f = fixture()
  let calls = 0
  try {
    const a = action()
    const adapter: DeliveryAdapter = { execute: async c => { calls++; return receipt(c.key) }, reconcile: async c => receipt(c.key) }
    for (const patch of [{ taskId: 'other' }, { artifactHash: 'b'.repeat(64) }, { kind: 'commit' as const },
      { target: 'other' }, { authorizationId: 'other' }, { required: false }]) {
      const result = await new DeliveryCoordinator(f.journal, { adapters: { deploy: adapter }, authorizations: [{ ...grant(a), ...patch }] }).run(request())
      assert.equal(result.status, 'stopped')
      assert.equal(result.actions[0]!.state, 'unauthorized')
    }
    const result = await new DeliveryCoordinator(f.journal, { adapters: { deploy: adapter } }).run({
      ...request(), authorizations: [grant(a)],
    } as DeliveryRequest)
    assert.equal(result.status, 'stopped')
    assert.equal(calls, 0)
  } finally { f.close() }
})

test('持久 intent 先于 execute；新实例读取 result 不重复外部动作', async () => {
  const f = fixture()
  let calls = 0
  try {
    const adapter: DeliveryAdapter = {
      execute: async c => { calls++; assert.equal(new DeliveryJournal(f.dir).read(c.key)!.state, 'intent'); return receipt(c.key) },
      reconcile: async () => { throw new Error('已有结果无需对账') },
    }
    const config = { adapters: { deploy: adapter }, authorizations: [grant(action())] }
    assert.equal((await new DeliveryCoordinator(f.journal, config).run(request())).status, 'completed')
    assert.equal((await new DeliveryCoordinator(new DeliveryJournal(f.dir), config).run(request())).actions[0]!.outcome!.externalId, 'release-1')
    assert.equal(calls, 1)
  } finally { f.close() }
})

test('外部成功但 SQLite 保存失败，新进程只 reconcile 精确 key，不能 execute', async () => {
  const f = fixture()
  try {
    const db = new DatabaseSync(f.journal.path)
    db.exec("CREATE TRIGGER fail_result BEFORE UPDATE ON delivery_actions BEGIN SELECT RAISE(FAIL, 'disk fault'); END")
    db.close()
    let calls = 0
    const adapter: DeliveryAdapter = { execute: async c => { calls++; return receipt(c.key) }, reconcile: async c => receipt(c.key) }
    const config = { adapters: { deploy: adapter }, authorizations: [grant(action())] }
    const result = await new DeliveryCoordinator(f.journal, config).run(request())
    assert.equal(result.actions[0]!.state, 'unknown')
    assert.equal(result.status, 'stopped')
    assert.equal(calls, 1)
    const key = deliveryActionKey(grant(action()))
    assert.equal(f.journal.read(key)!.state, 'intent')
    const db2 = new DatabaseSync(f.journal.path)
    db2.exec('DROP TRIGGER fail_result')
    db2.close()
    const output = execFileSync(process.execPath, ['--input-type=module', '-e', `
      import { DeliveryCoordinator, DeliveryJournal } from './src/delivery.ts'
      const input = JSON.parse(process.argv[2])
      const adapter = {
        execute() { throw new Error('禁止重复 execute') },
        async reconcile(c) {
          if (c.key !== process.argv[3]) throw new Error('key 不匹配')
          return { key: c.key, status: 'succeeded', evidence: '精确查询', externalId: 'release-1' }
        }
      }
      console.log(JSON.stringify(await new DeliveryCoordinator(new DeliveryJournal(process.argv[1]),
        { adapters: { deploy: adapter }, authorizations: [{ taskId: input.taskId, artifactHash: input.artifactHash, ...input.actions[0] }] }).run(input)))
    `, f.dir, JSON.stringify(request()), key], { cwd: new URL('..', import.meta.url), encoding: 'utf8' })
    assert.equal(JSON.parse(output).status, 'completed')
    assert.equal(f.journal.read(key)!.state, 'succeeded')
  } finally { f.close() }
})

test('未知、抛错、错误 key 和缺证据均不能放行或自动重做', async () => {
  for (const mode of ['throw', 'unknown', 'wrong-key', 'no-evidence']) {
    const f = fixture()
    let executions = 0, reconciliations = 0
    try {
      const adapter: DeliveryAdapter = {
        async execute(c) {
          executions++
          if (mode === 'throw') throw new Error('网络中断')
          return mode === 'unknown' ? receipt(c.key, 'unknown')
            : mode === 'wrong-key' ? receipt('other') : { ...receipt(c.key), evidence: '' }
        },
        async reconcile(c) { reconciliations++; return receipt(c.key, 'unknown') },
      }
      const coordinator = new DeliveryCoordinator(f.journal, { adapters: { deploy: adapter }, authorizations: [grant(action())] })
      assert.equal((await coordinator.run(request())).status, 'stopped')
      assert.equal((await coordinator.run(request())).status, 'stopped')
      assert.equal(executions, 1)
      assert.equal(reconciliations, 1)
    } finally { f.close() }
  }
})

test('optional 明确失败保留文件，required 失败停办；结果均持久且不重做', async () => {
  for (const required of [false, true]) {
    const f = fixture()
    try {
      const a = action('deploy', required)
      const adapter: DeliveryAdapter = { execute: async c => receipt(c.key, 'failed'), reconcile: async c => receipt(c.key) }
      const coordinator = new DeliveryCoordinator(f.journal, { adapters: { deploy: adapter }, authorizations: [grant(a)] })
      const result = await coordinator.run(request([a]))
      assert.equal(result.status, required ? 'stopped' : 'files-only')
      assert.equal(result.fileDelivery, 'preserved')
      assert.equal(result.actions[0]!.state, 'failed')
      assert.equal((await coordinator.run(request([a]))).actions[0]!.state, 'failed')
    } finally { f.close() }
  }
})

test('只有成功部署后的明确 health 失败才执行已授权 rollback，回滚成功不掩盖健康失败', async () => {
  for (const healthStatus of ['succeeded', 'failed', 'unknown'] as const) {
    const f = fixture()
    const calls: string[] = []
    try {
      const actions = [action('deploy'), action('health'), action('rollback')]
      const adapter: DeliveryAdapter = {
        async execute(c) {
          calls.push(c.kind)
          if (c.kind === 'health' || c.kind === 'rollback') assert.equal(c.deployment!.externalId, 'release-1')
          return receipt(c.key, c.kind === 'health' ? healthStatus : 'succeeded')
        },
        reconcile: async c => receipt(c.key, 'unknown'),
      }
      const result = await new DeliveryCoordinator(f.journal, {
        adapters: { deploy: adapter, health: adapter, rollback: adapter }, authorizations: actions.map(grant),
      }).run(request(actions))
      assert.deepEqual(calls, healthStatus === 'failed' ? ['deploy', 'health', 'rollback'] : ['deploy', 'health'])
      assert.equal(result.actions[2]!.state, healthStatus === 'failed' ? 'succeeded' : 'skipped')
      assert.equal(result.status, healthStatus === 'succeeded' ? 'completed' : 'stopped')
    } finally { f.close() }
  }
})

test('部署失败不 health/rollback；rollback 独立缺授权不得执行', async () => {
  const f = fixture()
  const calls: string[] = []
  try {
    const actions = [action('deploy', false), action('health', false), action('rollback', false)]
    const adapter: DeliveryAdapter = { execute: async c => { calls.push(c.kind); return receipt(c.key, 'failed') }, reconcile: async c => receipt(c.key) }
    const result = await new DeliveryCoordinator(f.journal, {
      adapters: { deploy: adapter, health: adapter, rollback: adapter }, authorizations: actions.map(grant),
    }).run(request(actions))
    assert.deepEqual(calls, ['deploy'])
    assert.deepEqual(result.actions.map(a => a.state), ['failed', 'skipped', 'skipped'])
    const f2 = fixture()
    try {
      const a2 = [action('deploy'), action('health'), action('rollback')]
      const result2 = await new DeliveryCoordinator(f2.journal, {
        adapters: { deploy: { execute: async c => receipt(c.key), reconcile: async c => receipt(c.key) }, health: adapter, rollback: adapter },
        authorizations: a2.slice(0, 2).map(grant),
      }).run(request(a2))
      assert.equal(result2.actions[2]!.state, 'unauthorized')
      assert.equal(result2.status, 'stopped')
      assert.deepEqual(calls, ['deploy', 'health'])
    } finally { f2.close() }
  } finally { f.close() }
})

test('拒绝重复 kind、错序、跨目标 health、无 deploy rollback 和非法合同', async () => {
  const f = fixture()
  try {
    const coordinator = new DeliveryCoordinator(f.journal)
    for (const actions of [[action(), action()], [action('health'), action('deploy')],
      [action('deploy'), { ...action('health'), target: 'other' }], [action('rollback')]]) {
      await assert.rejects(coordinator.run(request(actions)), /动作|部署|目标/)
    }
    for (const patch of [{ taskId: '' }, { artifactHash: 'not-a-hash' }, { actions: [{ ...action(), required: undefined }] }]) {
      await assert.rejects(coordinator.run({ ...request(), ...patch } as DeliveryRequest), /合同/)
    }
  } finally { f.close() }
})

test('改 authorizationId/required 不能绕过旧 intent 重做；宿主配置按构造时快照保存', async () => {
  const f = fixture()
  let calls = 0
  try {
    const a = action()
    const adapter: DeliveryAdapter = { execute: async c => { calls++; return receipt(c.key) }, reconcile: async c => receipt(c.key) }
    const config = { adapters: { deploy: adapter }, authorizations: [grant(a)] }
    const coordinator = new DeliveryCoordinator(f.journal, config)
    config.authorizations[0]!.target = 'mutated'
    assert.equal((await coordinator.run(request())).status, 'completed')
    const changed = { ...a, authorizationId: 'new-grant', required: false }
    const result = await new DeliveryCoordinator(f.journal, { adapters: { deploy: adapter }, authorizations: [grant(changed)] }).run(request([changed]))
    assert.equal(result.actions[0]!.state, 'conflict')
    assert.equal(calls, 1)
  } finally { f.close() }
})

test('并发 claim 仅一次 execute，其他调用不能通过未知对账解除正在执行', async () => {
  const f = fixture()
  let finish!: (r: DeliveryOutcome) => void
  let key = '', calls = 0
  try {
    const adapter: DeliveryAdapter = {
      execute(c) { calls++; key = c.key; return new Promise(resolve => { finish = resolve }) },
      reconcile: async c => receipt(c.key, 'unknown'),
    }
    const config = { adapters: { deploy: adapter }, authorizations: [grant(action())] }
    const first = new DeliveryCoordinator(f.journal, config).run(request())
    await new Promise(resolve => setImmediate(resolve))
    assert.equal((await new DeliveryCoordinator(new DeliveryJournal(f.dir), config).run(request())).status, 'stopped')
    finish(receipt(key))
    assert.equal((await first).status, 'completed')
    assert.equal(calls, 1)
    assert.equal(f.journal.read(key)!.state, 'succeeded')
  } finally { f.close() }
})

function git(cwd: string, args: string[]) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
}
function gitFixture() {
  const f = fixture()
  const source = join(f.dir, 'source')
  const work = join(f.dir, 'work')
  mkdirSync(source)
  git(source, ['init', '-q'])
  git(source, ['config', 'user.name', 'Delivery Test'])
  git(source, ['config', 'user.email', 'delivery@example.invalid'])
  writeFileSync(join(source, 'allowed.txt'), 'before\n')
  writeFileSync(join(source, 'extra.txt'), 'untouched\n')
  git(source, ['add', '--', 'allowed.txt', 'extra.txt'])
  git(source, ['commit', '-qm', 'initial'])
  git(f.dir, ['clone', '-q', '--no-hardlinks', source, work])
  writeFileSync(join(work, 'allowed.txt'), 'after\n')
  return { ...f, source, work, base: git(source, ['rev-parse', 'HEAD']) }
}

test('临时独立 Git 仓真实 commit，仅授权路径、实际 hash、来源不回写，重启精确对账', async () => {
  const f = gitFixture()
  try {
    const snapshot = await capture(f.work, ['allowed.txt'], 'test')
    const a = { ...action('commit'), target: f.work }
    const input = { taskId: 'task-1', artifactHash: snapshot.hash, actions: [a] }
    const adapter = createGitCommitAdapter({ cwd: f.work, sourceCwd: f.source, paths: ['allowed.txt'],
      author: { name: 'Delivery Test', email: 'delivery@example.invalid' } })
    const config = { adapters: { commit: adapter }, authorizations: [{ ...grant(a), artifactHash: snapshot.hash }] }
    const db = new DatabaseSync(f.journal.path)
    db.exec("CREATE TRIGGER fail_result BEFORE UPDATE ON delivery_actions BEGIN SELECT RAISE(FAIL, 'disk fault'); END")
    db.close()
    assert.equal((await new DeliveryCoordinator(f.journal, config).run(input)).status, 'stopped')
    const commitId = git(f.work, ['rev-parse', 'HEAD'])
    assert.notEqual(commitId, f.base)
    assert.equal(git(f.work, ['diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD']), 'allowed.txt')
    assert.equal(git(f.work, ['status', '--porcelain']), '')
    assert.equal(git(f.source, ['rev-parse', 'HEAD']), f.base)
    assert.equal(readFileSync(join(f.source, 'allowed.txt'), 'utf8'), 'before\n')
    const db2 = new DatabaseSync(f.journal.path)
    db2.exec('DROP TRIGGER fail_result')
    db2.close()
    const resumed = await new DeliveryCoordinator(new DeliveryJournal(f.dir), config).run(input)
    assert.equal(resumed.status, 'completed')
    assert.equal(resumed.actions[0]!.outcome!.externalId, commitId)
    assert.equal(git(f.work, ['rev-list', '--count', 'HEAD']), '2')
  } finally { f.close() }
})

test('Git adapter 拒绝旧 hash、范围外暂存、来源同仓、越界及 Git 元数据授权', async () => {
  for (const mode of ['hash', 'staging', 'source', 'traversal', 'metadata']) {
    const f = gitFixture()
    try {
      const snapshot = await capture(f.work, ['allowed.txt'], 'test')
      const a = { ...action('commit'), target: f.work }
      const input = { taskId: 'task-1', artifactHash: snapshot.hash, actions: [a] }
      if (mode === 'hash') writeFileSync(join(f.work, 'allowed.txt'), 'late change\n')
      if (mode === 'staging') { writeFileSync(join(f.work, 'extra.txt'), 'not authorized\n'); git(f.work, ['add', '--', 'extra.txt']) }
      const adapter = createGitCommitAdapter({ cwd: f.work, sourceCwd: mode === 'source' ? f.work : f.source,
        paths: [mode === 'traversal' ? '../source/allowed.txt' : mode === 'metadata' ? '.git/config' : 'allowed.txt'],
        author: { name: 'Delivery Test', email: 'delivery@example.invalid' } })
      const result = await new DeliveryCoordinator(f.journal, {
        adapters: { commit: adapter }, authorizations: [{ ...grant(a), artifactHash: snapshot.hash }],
      }).run(input)
      assert.equal(result.status, 'stopped')
      assert.equal(result.actions[0]!.state, 'failed')
      assert.equal(git(f.work, ['rev-parse', 'HEAD']), f.base)
      assert.equal(git(f.source, ['rev-parse', 'HEAD']), f.base)
    } finally { f.close() }
  }
})

test('真实 Git 提交新增、删除和含特殊字符路径，恢复核对原始 artifact hash', async () => {
  const f = gitFixture()
  try {
    const filename = 'new [literal] file.txt'
    unlinkSync(join(f.work, 'extra.txt'))
    writeFileSync(join(f.work, filename), 'new\n')
    const paths = ['allowed.txt', 'extra.txt', filename]
    const snapshot = await capture(f.work, paths, 'test')
    const a = { ...action('commit'), target: f.work }
    const adapter = createGitCommitAdapter({ cwd: f.work, sourceCwd: f.source, paths,
      author: { name: 'Delivery Test', email: 'delivery@example.invalid' } })
    const config = { adapters: { commit: adapter }, authorizations: [{ ...grant(a), artifactHash: snapshot.hash }] }
    const result = await new DeliveryCoordinator(f.journal, config).run({ ...request([a]), artifactHash: snapshot.hash })
    assert.equal(result.status, 'completed', JSON.stringify(result))
    assert.equal(git(f.work, ['show', `HEAD:${filename}`]), 'new')
    assert.equal(git(f.work, ['status', '--porcelain']), '')
    const reconciled = await adapter.reconcile(result.actions[0]!)
    assert.equal(reconciled.status, 'succeeded')
    assert.equal(reconciled.externalId, result.actions[0]!.outcome!.externalId)
    assert.equal(readFileSync(join(f.source, 'extra.txt'), 'utf8'), 'untouched\n')
  } finally { f.close() }
})

test('模型不能通过省略宿主 required 动作或降级 required 获得交付通过', async () => {
  const f = fixture()
  let calls = 0
  try {
    const adapter: DeliveryAdapter = { execute: async c => { calls++; return receipt(c.key) }, reconcile: async c => receipt(c.key) }
    const config = { adapters: { deploy: adapter }, authorizations: [grant(action())] }
    for (const actions of [[], [action('deploy', false)]]) {
      const result = await new DeliveryCoordinator(f.journal, config).run(request(actions))
      assert.equal(result.status, 'stopped')
      assert.ok(result.actions.some(a => a.kind === 'deploy' && a.state === 'unauthorized'))
    }
    assert.equal(calls, 0)
  } finally { f.close() }
})

test('异步执行期间请求被修改不能改变 manifest 任务/hash；adapter 上下文深只读', async () => {
  const f = fixture()
  try {
    const input = request()
    const adapter: DeliveryAdapter = {
      async execute(c) {
        assert.ok(Object.isFrozen(c))
        input.taskId = 'other'
        input.artifactHash = 'b'.repeat(64)
        return receipt(c.key)
      },
      reconcile: async c => receipt(c.key),
    }
    const result = await new DeliveryCoordinator(f.journal, { adapters: { deploy: adapter }, authorizations: [grant(action())] }).run(input)
    assert.equal(result.taskId, 'task-1')
    assert.equal(result.artifactHash, artifactHash)
  } finally { f.close() }
})

test('Git attributes 的暂存内容转换必须在 commit 前拒绝，来源不变', async () => {
  const f = gitFixture()
  try {
    writeFileSync(join(f.work, '.gitattributes'), 'allowed.txt text eol=lf\n')
    writeFileSync(join(f.work, 'allowed.txt'), 'after\r\n')
    const paths = ['allowed.txt', '.gitattributes']
    const snapshot = await capture(f.work, paths, 'test')
    const a = { ...action('commit'), target: f.work }
    const adapter = createGitCommitAdapter({ cwd: f.work, sourceCwd: f.source, paths,
      author: { name: 'Delivery Test', email: 'delivery@example.invalid' } })
    const result = await new DeliveryCoordinator(f.journal, {
      adapters: { commit: adapter }, authorizations: [{ ...grant(a), artifactHash: snapshot.hash }],
    }).run({ ...request([a]), artifactHash: snapshot.hash })
    assert.equal(result.actions[0]!.state, 'failed')
    assert.equal(git(f.work, ['rev-parse', 'HEAD']), f.base)
    assert.equal(git(f.source, ['rev-parse', 'HEAD']), f.base)
  } finally { f.close() }
})

test('SQLite intent 写入失败禁止调用 adapter；日志损坏不自动补造成功', async () => {
  const f = fixture()
  let calls = 0
  try {
    const adapter: DeliveryAdapter = { execute: async c => { calls++; return receipt(c.key) }, reconcile: async c => receipt(c.key) }
    const config = { adapters: { deploy: adapter }, authorizations: [grant(action())] }
    const db = new DatabaseSync(f.journal.path)
    db.exec("CREATE TRIGGER fail_intent BEFORE INSERT ON delivery_actions BEGIN SELECT RAISE(FAIL, 'intent fault'); END")
    assert.equal((await new DeliveryCoordinator(f.journal, config).run(request())).status, 'stopped')
    assert.equal(calls, 0)
    db.exec('DROP TRIGGER fail_intent')
    assert.equal((await new DeliveryCoordinator(f.journal, config).run(request())).status, 'completed')
    db.prepare('UPDATE delivery_actions SET outcome=?').run(JSON.stringify(receipt('wrong-key')))
    assert.equal((await new DeliveryCoordinator(f.journal, config).run(request())).actions[0]!.state, 'unknown')
    assert.equal(calls, 1)
    db.close()
  } finally { f.close() }
})

test('没有匹配提交、伪造 marker/hash 的提交不能通过 Git reconcile，绝不重做', async () => {
  const f = gitFixture()
  try {
    const snapshot = await capture(f.work, ['allowed.txt'], 'test')
    const a = { ...action('commit'), target: f.work }
    const c = { ...grant(a), artifactHash: snapshot.hash, key: deliveryActionKey({ ...grant(a), artifactHash: snapshot.hash }) }
    const adapter = createGitCommitAdapter({ cwd: f.work, sourceCwd: f.source, paths: ['allowed.txt'],
      author: { name: 'Delivery Test', email: 'delivery@example.invalid' } })
    assert.equal((await adapter.reconcile(c)).status, 'unknown')
    git(f.work, ['-c', 'user.name=Delivery Test', '-c', 'user.email=delivery@example.invalid',
      'commit', '--allow-empty', '-qm', `wrong\n\nDelivery-Untracked: []\nDelivery-Key: ${c.key}\nDelivery-Artifact: ${c.artifactHash}`])
    assert.equal((await adapter.reconcile(c)).status, 'unknown')
    assert.equal(git(f.work, ['rev-list', '--count', 'HEAD']), '2')
    assert.equal(git(f.source, ['rev-parse', 'HEAD']), f.base)
  } finally { f.close() }
})

test('rollback 明确失败及缺 adapter 均遵循 required 分级；缺部署身份阻断 health', async () => {
  for (const required of [true, false]) {
    const f = fixture()
    try {
      const actions = [action('deploy', required), action('health', required), action('rollback', required)]
      const success: DeliveryAdapter = { execute: async c => receipt(c.key), reconcile: async c => receipt(c.key) }
      const failure: DeliveryAdapter = { execute: async c => receipt(c.key, 'failed'), reconcile: async c => receipt(c.key, 'failed') }
      const result = await new DeliveryCoordinator(f.journal, {
        adapters: { deploy: success, health: failure, rollback: failure }, authorizations: actions.map(grant),
      }).run(request(actions))
      assert.equal(result.actions[2]!.state, 'failed')
      assert.equal(result.status, required ? 'stopped' : 'files-only')
    } finally { f.close() }
  }
  const f = fixture()
  try {
    assert.equal((await new DeliveryCoordinator(f.journal, { authorizations: [grant(action())] }).run(request())).actions[0]!.state, 'unavailable')
    const noIdentity: DeliveryAdapter = { execute: async c => ({ key: c.key, status: 'succeeded', evidence: '无发布身份' }), reconcile: async c => receipt(c.key, 'unknown') }
    const result = await new DeliveryCoordinator(f.journal, {
      adapters: { deploy: noIdentity }, authorizations: [grant(action()), grant(action('health'))],
    }).run(request([action(), action('health')]))
    assert.deepEqual(result.actions.map(a => a.state), ['unknown', 'skipped'])
  } finally { f.close() }
})

test('独立交付引用保留 HEAD、index 和原成果 hash，重启精确核验引用', async () => {
  const f = gitFixture()
  try {
    writeFileSync(join(f.work, 'new.txt'), 'new\n')
    const paths = ['allowed.txt', 'new.txt']
    const snapshot = await capture(f.work, paths, 'test')
    const a = { ...action('commit'), target: f.work }
    const adapter = createGitCommitAdapter({ cwd: f.work, sourceCwd: f.source, paths, preserveWorkspace: true,
      author: { name: 'Delivery Test', email: 'delivery@example.invalid' } })
    const input = { ...request([a]), artifactHash: snapshot.hash }
    const config = { adapters: { commit: adapter }, authorizations: [{ ...grant(a), artifactHash: snapshot.hash }] }
    const before = git(f.work, ['status', '--porcelain'])
    const result = await new DeliveryCoordinator(f.journal, config).run(input)
    assert.equal(result.status, 'completed', JSON.stringify(result))
    assert.equal(git(f.work, ['rev-parse', 'HEAD']), f.base)
    assert.equal(git(f.work, ['status', '--porcelain']), before)
    assert.equal((await capture(f.work, paths, 'after')).hash, snapshot.hash)
    const id = result.actions[0]!.outcome!.externalId!
    assert.notEqual(id, f.base)
    assert.equal(git(f.work, ['rev-parse', `refs/onenpc/delivery/${result.actions[0]!.key}`]), id)
    assert.equal((await adapter.reconcile(result.actions[0]!)).externalId, id)
  } finally { f.close() }
})

test('空仓独立交付引用可生成根提交，但不会把无 HEAD 误当损坏仓恢复', async () => {
  const f = fixture()
  try {
    const source = join(f.dir, 'source'), work = join(f.dir, 'work')
    mkdirSync(source); mkdirSync(work)
    git(source, ['init', '-q']); git(work, ['init', '-q'])
    writeFileSync(join(work, 'new.txt'), 'root\n')
    const snapshot = await capture(work, ['new.txt'], 'test')
    const a = { ...action('commit'), target: work }
    const adapter = createGitCommitAdapter({ cwd: work, sourceCwd: source, paths: ['new.txt'], preserveWorkspace: true,
      author: { name: 'Delivery Test', email: 'delivery@example.invalid' } })
    const c = { ...grant(a), artifactHash: snapshot.hash, key: deliveryActionKey({ ...grant(a), artifactHash: snapshot.hash }) }
    const result = await adapter.execute(c)
    assert.equal(result.status, 'succeeded', result.evidence)
    assert.equal(git(work, ['show', `${result.externalId}:new.txt`]), 'root')
    assert.equal((await capture(work, ['new.txt'], 'after')).hash, snapshot.hash)
    assert.equal((await adapter.reconcile(c)).status, 'succeeded')
  } finally { f.close() }
})

test('部署后 required health 被省略必须停办，不能继续其他条件动作', async () => {
  const f = fixture()
  try {
    const adapter: DeliveryAdapter = { execute: async c => receipt(c.key), reconcile: async c => receipt(c.key) }
    const result = await new DeliveryCoordinator(f.journal, {
      authorizations: [grant(action()), grant(action('health'))], adapters: { deploy: adapter },
    }).run(request())
    assert.equal(result.status, 'stopped')
    assert.equal(result.actions.at(-1)!.state, 'unauthorized')
  } finally { f.close() }
})

test('Git 元数据链接及非可信配置停办；仓库 hooks 不得执行', async () => {
  for (const mode of ['hook', 'filter', 'include', 'worktree', 'attributes', 'objects-link']) {
    const f = gitFixture()
    try {
      const marker = join(f.dir, 'hook-ran')
      const hook = join(f.work, '.git', 'hooks', 'pre-commit')
      writeFileSync(hook, `#!/bin/sh\ntouch '${marker}'\nexit 1\n`)
      chmodSync(hook, 0o755)
      if (mode === 'filter') git(f.work, ['config', 'filter.bad.clean', `touch '${marker}'`])
      if (mode === 'include') git(f.work, ['config', 'include.path', join(f.source, '.git', 'config')])
      if (mode === 'worktree') git(f.work, ['config', 'core.worktree', f.source])
      if (mode === 'attributes') git(f.work, ['config', 'core.attributesFile', join(f.source, 'allowed.txt')])
      if (mode === 'objects-link') {
        rmSync(join(f.work, '.git', 'objects'), { recursive: true })
        symlinkSync(join(f.source, '.git', 'objects'), join(f.work, '.git', 'objects'))
      }
      const a = { ...action('commit'), target: f.work }
      const hash = mode === 'worktree' ? artifactHash : (await capture(f.work, ['allowed.txt'], 'test')).hash
      const adapter = createGitCommitAdapter({ cwd: f.work, sourceCwd: f.source, paths: ['allowed.txt'],
        author: { name: 'Test', email: 'test@example.invalid' } })
      const c = { ...grant(a), artifactHash: hash, key: deliveryActionKey({ ...grant(a), artifactHash: hash }) }
      const result = await adapter.execute(c)
      assert.equal(result.status, mode === 'hook' ? 'succeeded' : 'failed', result.evidence)
      assert.throws(() => readFileSync(marker), /ENOENT/)
      assert.equal(git(f.source, ['rev-parse', 'HEAD']), f.base)
    } finally { f.close() }
  }
})

test('health unknown 恢复为明确 failed 后 rollback 仅一次；再次进入不重发任一动作', async () => {
  const f = fixture()
  const calls: string[] = []
  try {
    const actions = [action('deploy'), action('health'), action('rollback')]
    const adapter: DeliveryAdapter = {
      async execute(c) { calls.push(`execute:${c.kind}`); return receipt(c.key, c.kind === 'health' ? 'unknown' : 'succeeded') },
      async reconcile(c) { calls.push(`reconcile:${c.kind}`); return receipt(c.key, 'failed') },
    }
    const config = { authorizations: actions.map(grant), adapters: { deploy: adapter, health: adapter, rollback: adapter } }
    const first = await new DeliveryCoordinator(f.journal, config).run(request(actions))
    assert.equal(first.actions[2]!.state, 'skipped')
    for (let i = 0; i < 2; i++) {
      const result = await new DeliveryCoordinator(new DeliveryJournal(f.dir), config).run(request(actions))
      assert.equal(result.status, 'stopped')
      assert.equal(result.actions[2]!.state, 'succeeded')
    }
    assert.deepEqual(calls, ['execute:deploy', 'execute:health', 'reconcile:health', 'execute:rollback'])
  } finally { f.close() }
})

test('reconcile 模式不 claim/execute 未开始动作，已有 unknown 只对账，终态无需 adapter', async () => {
  const f = fixture()
  const calls: string[] = []
  try {
    const actions = [action('deploy'), action('health'), action('rollback')]
    const adapter: DeliveryAdapter = {
      async execute(c) { calls.push(`execute:${c.kind}`); return receipt(c.key, 'unknown') },
      async reconcile(c) { calls.push(`reconcile:${c.kind}`); return receipt(c.key) },
    }
    const config = { authorizations: actions.map(grant), adapters: { deploy: adapter, health: adapter, rollback: adapter } }
    const coordinator = new DeliveryCoordinator(f.journal, config)
    const none = await coordinator.run(request(actions), 'reconcile')
    assert.equal(none.actions[0]!.state, 'skipped')
    assert.equal(f.journal.read(deliveryActionKey(grant(actions[0]!))), undefined)
    assert.deepEqual(calls, [])
    await coordinator.run(request(actions))
    const reconciled = await coordinator.run(request(actions), 'reconcile')
    assert.equal(reconciled.actions[0]!.state, 'succeeded')
    assert.equal(reconciled.actions[1]!.state, 'skipped')
    assert.equal(f.journal.read(deliveryActionKey(grant(actions[1]!))), undefined)
    assert.deepEqual(calls, ['execute:deploy', 'reconcile:deploy'])
    const terminal = await new DeliveryCoordinator(f.journal).run(request(actions), 'reconcile')
    assert.equal(terminal.actions[0]!.state, 'succeeded')
    const revoked = await new DeliveryCoordinator(f.journal, {
      authorizations: [{ ...grant(actions[0]!), authorizationId: 'new-admin-grant' }],
    }).run(request(actions), 'reconcile')
    assert.equal(revoked.actions[0]!.state, 'succeeded')
    assert.deepEqual(calls, ['execute:deploy', 'reconcile:deploy'])
  } finally { f.close() }
})
