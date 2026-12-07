import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

interface Lease { cwd: string; commonDir: string; taskId: string; token: string }
interface WorkspaceAPI {
  claimWorkspace(cwd: string, taskId: string, token?: string): Promise<Lease>
  releaseWorkspace(lease: Lease): Promise<void>
}
const moduleURL = new URL('../src/workspace.ts', import.meta.url).href
async function api(): Promise<WorkspaceAPI> {
  const loaded = await import(moduleURL).catch(() => undefined)
  assert.ok(loaded?.claimWorkspace && loaded?.releaseWorkspace, '工作区租约 API 尚未实现')
  return loaded
}
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'onenpc-workspace-'))
  function repo(name = '中文 空格仓库') {
    const cwd = join(root, name)
    mkdirSync(cwd)
    execFileSync('git', ['init', '--quiet', cwd])
    return realpathSync(cwd)
  }
  return { root, repo, cleanup: () => rmSync(root, { recursive: true, force: true }) }
}
const lock = (commonDir: string) => join(commonDir, 'onenpc-workspace-lease')
const metadata = (commonDir: string) => join(lock(commonDir), 'owner.json')

test('同仓不同 owner 并发只允许一个成功，中文空格路径及空仓可领', async () => {
  const f = fixture()
  try {
    const { claimWorkspace, releaseWorkspace } = await api()
    const cwd = f.repo()
    const results = await Promise.allSettled([claimWorkspace(cwd, 'a'), claimWorkspace(cwd, 'b')])
    const passed = results.filter(r => r.status === 'fulfilled')
    assert.equal(passed.length, 1)
    const winner = passed[0] as PromiseFulfilledResult<Lease>
    const failed = results.find(r => r.status === 'rejected') as PromiseRejectedResult
    assert.match(String(failed.reason), /重叠/)
    assert.equal(winner.value.cwd, cwd)
    assert.equal(winner.value.commonDir, realpathSync(join(cwd, '.git')))
    assert.match(winner.value.token, /^[0-9a-f-]{36}$/)
    const record = JSON.parse(readFileSync(metadata(winner.value.commonDir), 'utf8'))
    assert.equal(record.taskId, winner.value.taskId)
    assert.equal(record.token, winner.value.token)
    assert.equal(record.cwd, cwd)
    assert.equal(record.pid, process.pid)
    assert.ok(Number.isFinite(Date.parse(record.time)))
    await releaseWorkspace(winner.value)
    assert.equal(existsSync(lock(winner.value.commonDir)), false)
  } finally { f.cleanup() }
})

test('同 taskId 无明确 token 拒领，正确 token 幂等续领', async () => {
  const f = fixture()
  try {
    const { claimWorkspace, releaseWorkspace } = await api()
    const cwd = f.repo()
    const first = await claimWorkspace(cwd, 'same')
    await assert.rejects(claimWorkspace(cwd, 'same'), /重叠/)
    await assert.rejects(claimWorkspace(cwd, 'same', 'wrong'), /重叠/)
    assert.deepEqual(await claimWorkspace(cwd, 'same', first.token), first)
    await assert.rejects(claimWorkspace(cwd, 'other', first.token), /重叠/)
    await releaseWorkspace(first)
  } finally { f.cleanup() }
})

test('错误 token、错误 taskId 和旧租约不能释放他人租约', async () => {
  const f = fixture()
  try {
    const { claimWorkspace, releaseWorkspace } = await api()
    const first = await claimWorkspace(f.repo(), 'a')
    const before = readFileSync(metadata(first.commonDir), 'utf8')
    await assert.rejects(releaseWorkspace({ ...first, token: 'wrong' }), /重叠/)
    await assert.rejects(releaseWorkspace({ ...first, taskId: 'other' }), /重叠/)
    assert.equal(readFileSync(metadata(first.commonDir), 'utf8'), before)
    await releaseWorkspace(first)
    await releaseWorkspace(first)
    const second = await claimWorkspace(first.cwd, 'b')
    await assert.rejects(releaseWorkspace(first), /重叠/)
    assert.equal(JSON.parse(readFileSync(metadata(second.commonDir), 'utf8')).taskId, 'b')
    await releaseWorkspace(second)
  } finally { f.cleanup() }
})

test('独立 Git 仓库可同时持有租约', async () => {
  const f = fixture()
  try {
    const { claimWorkspace, releaseWorkspace } = await api()
    const leases = await Promise.all([claimWorkspace(f.repo('one'), 'a'), claimWorkspace(f.repo('two'), 'b')])
    assert.notEqual(leases[0].commonDir, leases[1].commonDir)
    await Promise.all(leases.map(releaseWorkspace))
  } finally { f.cleanup() }
})

test('不同 git worktree 与路径别名共用 commonDir 锁', async () => {
  const f = fixture()
  try {
    const { claimWorkspace, releaseWorkspace } = await api()
    const cwd = f.repo()
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--quiet', '--allow-empty', '-m', 'fixture'], { cwd })
    const worktree = join(f.root, '另一个 worktree')
    execFileSync('git', ['worktree', 'add', '--quiet', '-b', 'other', worktree], { cwd })
    const alias = join(f.root, 'alias')
    symlinkSync(cwd, alias)
    const first = await claimWorkspace(alias, 'a')
    assert.equal(first.cwd, cwd)
    await assert.rejects(claimWorkspace(worktree, 'b'), /重叠/)
    await releaseWorkspace(first)
    const next = await claimWorkspace(worktree, 'b')
    assert.equal(next.commonDir, first.commonDir)
    await releaseWorkspace(next)
  } finally { f.cleanup() }
})

test('空目录、损坏及未知 JSON、死亡 PID 与陈旧记录均拒抢且不覆盖', async () => {
  const f = fixture()
  try {
    const { claimWorkspace, releaseWorkspace } = await api()
    const cwd = f.repo()
    const commonDir = realpathSync(join(cwd, '.git'))
    mkdirSync(lock(commonDir))
    await assert.rejects(claimWorkspace(cwd, 'a'), /重叠/)
    for (const body of ['{', '{}', 'null', JSON.stringify({ taskId: 'a', token: 'known', cwd, pid: 99999999, time: '1970-01-01T00:00:00.000Z', unknown: true })]) {
      writeFileSync(metadata(commonDir), body)
      await assert.rejects(claimWorkspace(cwd, 'a', 'known'), /重叠/)
      await assert.rejects(releaseWorkspace({ cwd, commonDir, taskId: 'a', token: 'known' }), /重叠/)
      assert.equal(readFileSync(metadata(commonDir), 'utf8'), body)
    }
    const body = JSON.stringify({ taskId: 'old', token: 'known', cwd, pid: 99999999, time: '1970-01-01T00:00:00.000Z' })
    writeFileSync(metadata(commonDir), body)
    await assert.rejects(claimWorkspace(cwd, 'a'), /重叠/)
    assert.equal(readFileSync(metadata(commonDir), 'utf8'), body)
  } finally { f.cleanup() }
})

test('租约目录符号链接和元数据符号链接拒绝，不触碰链接目标', async () => {
  const f = fixture()
  try {
    const { claimWorkspace, releaseWorkspace } = await api()
    const cwd = f.repo()
    const commonDir = realpathSync(join(cwd, '.git'))
    const outside = join(f.root, 'outside')
    mkdirSync(outside)
    const target = join(outside, 'owner.json')
    const body = JSON.stringify({ taskId: 'a', token: 'known', cwd, pid: process.pid, time: new Date().toISOString() })
    writeFileSync(target, body)
    symlinkSync(outside, lock(commonDir))
    const lease = { cwd, commonDir, taskId: 'a', token: 'known' }
    await assert.rejects(claimWorkspace(cwd, 'a', 'known'), /重叠/)
    await assert.rejects(releaseWorkspace(lease), /重叠/)
    unlinkSync(lock(commonDir))
    mkdirSync(lock(commonDir))
    symlinkSync(target, metadata(commonDir))
    await assert.rejects(claimWorkspace(cwd, 'a', 'known'), /重叠/)
    await assert.rejects(releaseWorkspace(lease), /重叠/)
    assert.equal(readFileSync(target, 'utf8'), body)
  } finally { f.cleanup() }
})

test('伪造 commonDir 与释放目录含未知文件时拒绝删除', async () => {
  const f = fixture()
  try {
    const { claimWorkspace, releaseWorkspace } = await api()
    const first = await claimWorkspace(f.repo('one'), 'a')
    const second = await claimWorkspace(f.repo('two'), 'a', first.token)
    await assert.rejects(releaseWorkspace({ ...first, commonDir: second.commonDir }), /重叠/)
    writeFileSync(join(lock(first.commonDir), 'unknown'), '保留')
    await assert.rejects(releaseWorkspace(first), /重叠/)
    assert.equal(existsSync(metadata(first.commonDir)), true)
    await releaseWorkspace(second)
  } finally { f.cleanup() }
})

test('两个独立 Node 进程争抢同仓只允许一个 owner', async () => {
  const f = fixture()
  try {
    const { releaseWorkspace } = await api()
    const cwd = f.repo()
    const script = `
      const { claimWorkspace } = await import(process.argv[1])
      try {
        console.log(JSON.stringify({ lease: await claimWorkspace(process.argv[2], process.argv[3]) }))
      } catch (error) {
        console.log(JSON.stringify({ error: error.message }))
      }
    `
    const run = promisify(execFile)
    const outputs = await Promise.all(['process-a', 'process-b'].map(taskId =>
      run(process.execPath, ['--input-type=module', '-e', script, moduleURL, cwd, taskId], {
        timeout: 10_000, env: { ...process.env, DSH_HOME: join(f.root, taskId) }
      })
    ))
    const results = outputs.map(output => JSON.parse(output.stdout) as { lease?: Lease; error?: string })
    assert.equal(results.filter(result => result.lease).length, 1)
    assert.match(results.find(result => result.error)?.error ?? '', /重叠/)
    await releaseWorkspace(results.find(result => result.lease)!.lease!)
    assert.equal(existsSync(lock(realpathSync(join(cwd, '.git')))), false)
  } finally { f.cleanup() }
})
