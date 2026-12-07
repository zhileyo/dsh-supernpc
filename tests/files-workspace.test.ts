import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync, readFileSync, existsSync, chmodSync, symlinkSync, renameSync, cpSync, readdirSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { join } from 'node:path'
import { canonicalWorkspace, capture, assertWriteAttribution } from '../src/evidence.ts'
import { claimWorkspace, releaseWorkspace, workspaceOwner, assertTaskWorkspace, createTaskWorkspace, verificationWorkspace, git } from '../src/workspace.ts'
import type { Task } from '../src/domain.ts'
import { createHash } from 'node:crypto'
import { fixture, fileWorkspace } from './files-fixture.ts'

test('普通目录识别、不可变基线、独立施工及验证副本，不创建 Git', async () => {
  const f = fixture()
  assert.equal(await canonicalWorkspace(f.source), f.source)
  const ws = await fileWorkspace(f)
  assert.equal(ws.mode, 'files')
  await assertTaskWorkspace(ws)
  const before = await capture(ws.cwd, undefined, 'work')
  assert.equal(before.files.length, 0)
  writeFileSync(join(ws.cwd, 'a.txt'), 'edited')
  const after = await capture(ws.cwd, ['a.txt'], 'work')
  assert.equal(after.files[0]?.content, 'edited')
  const copy = await verificationWorkspace(ws.cwd, join(f.root, 'checks'))
  assert.equal((await capture(copy.cwd, undefined, '')).hash, after.hash)
  assert.notEqual(copy.cwd, ws.cwd)
  assert.equal(readFileSync(join(f.source, 'a.txt'), 'utf8'), 'original')
  for (const cwd of [f.source, ws.cwd, copy.cwd]) assert.equal(existsSync(join(cwd, '.git')), false)
  chmodSync(join(ws.cwd, 'a.txt'), 0o755)
  assert.notEqual((await capture(ws.cwd, undefined, 'work')).hash, after.hash)
})

test('文件租约跨 home 共用、父子重叠阻断、精确 token 续领和释放', async () => {
  const f = fixture()
  mkdirSync(join(f.source, 'child'))
  const first = await claimWorkspace(f.source, 't', 'token', { fileLeaseRoot: f.leases })
  await assert.rejects(claimWorkspace(join(f.source, 'child'), 'other', 'x', { fileLeaseRoot: f.leases }), /重叠/)
  assert.deepEqual(await workspaceOwner(join(f.source, 'child'), { fileLeaseRoot: f.leases }), first)
  assert.deepEqual(await claimWorkspace(f.source, 't', 'token', { fileLeaseRoot: f.leases }), first)
  await assert.rejects(releaseWorkspace({ ...first, token: 'wrong' }), /重叠/)
  await releaseWorkspace(first)
  assert.equal(await workspaceOwner(f.source, { fileLeaseRoot: f.leases }), undefined)
})

test('来源目录身份变化、基线改写、reserved 均拒绝恢复', async () => {
  const f = fixture()
  const ws = await fileWorkspace(f)
  await assert.rejects(assertTaskWorkspace({ ...ws, state: 'reserved' }))
  writeFileSync(join(f.source, 'a.txt'), 'source changed')
  await assertTaskWorkspace(ws)
  assert.equal((await capture(ws.cwd, undefined, '')).files.length, 0)
  chmodSync(join(f.root, 'work', 'baseline.json'), 0o600)
  writeFileSync(join(f.root, 'work', 'baseline.json'), '{}')
  await assert.rejects(assertTaskWorkspace(ws), /基线/)
  const other = fixture()
  const work = await fileWorkspace(other)
  renameSync(other.source, join(other.root, 'old'))
  mkdirSync(other.source)
  await assert.rejects(assertTaskWorkspace(work), /身份/)
})

test('软链接、二进制、超限及嵌套 Git 均拒绝，不将损坏 Git 降级', async () => {
  for (const kind of ['link', 'binary', 'large', 'nested', 'broken']) {
    const f = fixture()
    if (kind === 'link') symlinkSync(join(f.source, 'a.txt'), join(f.source, 'link'))
    if (kind === 'binary') writeFileSync(join(f.source, 'bin'), Buffer.from([0, 255]))
    if (kind === 'large') writeFileSync(join(f.source, 'large'), 'a'.repeat(2_000_001))
    if (kind === 'nested') { mkdirSync(join(f.source, 'nested')); await git(join(f.source, 'nested'), ['init', '--quiet']) }
    if (kind === 'broken') writeFileSync(join(f.source, '.git'), 'broken')
    await assert.rejects(fileWorkspace(f))
  }
  const f = fixture()
  await git(f.source, ['init', '--quiet'])
  mkdirSync(join(f.source, 'child'))
  await assert.rejects(canonicalWorkspace(join(f.source, 'child')), /根目录/)
})

test('文件归因使用基线并拒绝未登记变化和模式变化', async () => {
  const f = fixture()
  const ws = await fileWorkspace(f)
  const before = await capture(ws.cwd, undefined, 'work')
  writeFileSync(join(ws.cwd, 'a.txt'), 'edited')
  const after = await capture(ws.cwd, undefined, 'work')
  const sha = (s: string) => createHash('sha256').update(s).digest('hex')
  const task = { workspace: ws, writes: [{ id: 'w', attemptId: 'work', path: 'a.txt', state: 'written',
    beforeContent: 'original', beforeHash: sha('original'), beforeMode: 0o644,
    afterHash: sha('edited'), afterMode: 0o644 }] } as unknown as Task
  await assertWriteAttribution(ws.cwd, before, after, task)
  await assert.rejects(assertWriteAttribution(ws.cwd, before, after, { ...task, writes: [] }), /归因/)
  chmodSync(join(ws.cwd, 'a.txt'), 0o755)
  await assert.rejects(assertWriteAttribution(ws.cwd, before, await capture(ws.cwd, undefined, 'work'), task), /模式|归因/)
})

test('施工目录被同正文副本替换仍拒绝旧所有权', async () => {
  const f = fixture()
  const ws = await fileWorkspace(f)
  renameSync(ws.cwd, join(f.root, 'original-work'))
  cpSync(join(f.root, 'original-work'), ws.cwd, { recursive: true })
  await assert.rejects(assertTaskWorkspace(ws), /身份/)
})

test('来源下嵌套裸仓不能作为普通文本降级复制', async () => {
  const f = fixture()
  mkdirSync(join(f.source, 'bare'))
  await git(join(f.source, 'bare'), ['init', '--bare', '--quiet'])
  await assert.rejects(fileWorkspace(f), /Git/)
})

test('两个独立进程不同 DSH_HOME 共用管理员租约根，只允许一个任务成功', async () => {
  const f = fixture()
  const script = `
    const { claimWorkspace } = await import(process.argv[1])
    try { console.log(JSON.stringify({ lease: await claimWorkspace(process.argv[2], process.argv[3], undefined, { fileLeaseRoot: process.argv[4] }) })) }
    catch(error) { console.log(JSON.stringify({ error: error.message })) }
  `
  const run = promisify(execFile)
  const outputs = await Promise.all(['a', 'b'].map(taskId => run(process.execPath,
    ['--input-type=module', '-e', script, new URL('../src/workspace.ts', import.meta.url).href, f.source, taskId, f.leases],
    { timeout: 10_000, env: { ...process.env, DSH_HOME: join(f.root, taskId), HOME: join(f.root, taskId) } })))
  const results = outputs.map(o => JSON.parse(o.stdout))
  assert.equal(results.filter(r => r.lease).length, 1)
  assert.match(results.find(r => r.error).error, /重叠/)
  await releaseWorkspace(results.find(r => r.lease).lease)
})

test('租约源目录替换或未知注册记录阻断续领与释放，保留记录', async () => {
  const f = fixture()
  const first = await claimWorkspace(f.source, 't', 'token', { fileLeaseRoot: f.leases })
  const name = readdirSync(f.leases)[0]!
  const body = readFileSync(join(f.leases, name), 'utf8')
  renameSync(f.source, join(f.root, 'old-source'))
  mkdirSync(f.source)
  await assert.rejects(claimWorkspace(f.source, 't', 'token', { fileLeaseRoot: f.leases }), /身份|重叠/)
  await assert.rejects(releaseWorkspace(first), /身份|重叠/)
  assert.equal(readFileSync(join(f.leases, name), 'utf8'), body)
})

test('默认管理员租约根不随 HOME、TMPDIR 或 DSH_HOME 改变', async () => {
  const api = await import('../src/file-workspace.ts')
  assert.ok('defaultFileLeaseRoot' in api, '缺少同 UID 固定租约根')
  const getRoot = (api as unknown as { defaultFileLeaseRoot(): string }).defaultFileLeaseRoot
  const before = getRoot(), saved = { HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, DSH_HOME: process.env.DSH_HOME }
  try {
    process.env.HOME = '/nonexistent-home'
    process.env.TMPDIR = '/nonexistent-temp'
    process.env.DSH_HOME = '/nonexistent-dsh'
    assert.equal(getRoot(), before)
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})

test('管理员租约根与来源重叠时拒绝，不能写入来源', async () => {
  const f = fixture()
  await assert.rejects(claimWorkspace(f.source, 't', 'token', { fileLeaseRoot: join(f.source, 'leases') }), /重叠/)
  assert.deepEqual(readdirSync(f.source), ['a.txt'])
})

test('有连续写链的新增父目录可以归因，额外空目录不能吞入成果', async () => {
  const f = fixture(), ws = await fileWorkspace(f)
  const before = await capture(ws.cwd, undefined, 'work')
  const sha = (s: string) => createHash('sha256').update(s).digest('hex')
  const task = { workspace: ws, writes: [{
    id: 'w', attemptId: 'work', path: 'docs/new.txt', state: 'written',
    beforeContent: null, beforeHash: null, afterHash: sha('new'), afterMode: 0o644,
  }] } as unknown as Task
  mkdirSync(join(ws.cwd, 'docs'))
  writeFileSync(join(ws.cwd, 'docs', 'new.txt'), 'new')
  await assertWriteAttribution(ws.cwd, before, await capture(ws.cwd, undefined, 'work'), task)
  mkdirSync(join(ws.cwd, 'unknown'))
  await assert.rejects(assertWriteAttribution(ws.cwd, before, await capture(ws.cwd, undefined, 'work'), task), /目录|归因/)
})

test('租约 JSON 含未知字段时不能续领或释放', async () => {
  const f = fixture()
  const lease = await claimWorkspace(f.source, 't', 'token', { fileLeaseRoot: f.leases })
  const file = join(f.leases, readdirSync(f.leases)[0]!)
  const body = JSON.parse(readFileSync(file, 'utf8'))
  writeFileSync(file, JSON.stringify({ ...body, unknown: true }))
  await assert.rejects(claimWorkspace(f.source, 't', 'token', { fileLeaseRoot: f.leases }), /重叠/)
  await assert.rejects(releaseWorkspace(lease), /重叠/)
})

test('普通来源缺少显式文件基线不得被低层 API 伪装为空 Git 仓', async () => {
  const f = fixture()
  const cwd = join(f.root, 'work', 'repo')
  await assert.rejects(createTaskWorkspace({ source: f.source, cwd, taskId: 't', token: 'token',
    base: null, state: 'reserved' }), /Git|文件|基线/)
  assert.equal(existsSync(join(cwd, '.git')), false)
})
