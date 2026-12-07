import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createHash, randomUUID } from 'node:crypto'
import {
  constants, closeSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync,
  readFileSync, readSync, readdirSync, realpathSync, rmdirSync, unlinkSync, writeFileSync, writeSync, fchmodSync
} from 'node:fs'
import type { Stats } from 'node:fs'
import { realpath, mkdir, readFile, lstat, writeFile, mkdtemp, chmod, unlink } from 'node:fs/promises'
import { isAbsolute, join, resolve, relative, sep } from 'node:path'
import { assertFileWorkspace, claimFileWorkspace, createFileWorkspace, fileBaseline, fileVerificationCopy,
  fileWorkspaceOwner, releaseFileWorkspace, scanTextTree } from './file-workspace.ts'
import type { FileBaseline, FileLeaseOptions } from './file-workspace.ts'

export interface WorkspaceLease { cwd: string; commonDir: string; taskId: string; token: string
  mode?: 'files'; sourceIdentity?: string }
export interface TaskWorkspace {
  source: string; cwd: string; taskId: string; token: string; base: string | null
  state: 'reserved' | 'ready'
  mode?: 'git' | 'files'
  baseline?: FileBaseline
  identity?: string
  gitBaseline?: { hash: string }
  baselineTree?: string
}
interface Owner { cwd: string; taskId: string; token: string; pid: number; time: string }
const exec = promisify(execFile)
/** 不消费宿主 Git 注入变量、全局模板/钩子或文件监视器。 */
export function git(cwd: string, args: string[]) {
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null', GIT_TERMINAL_PROMPT: '0' }
  for (const key of Object.keys(env)) {
    if (key.startsWith('GIT_') && !['GIT_CONFIG_NOSYSTEM', 'GIT_CONFIG_GLOBAL', 'GIT_TERMINAL_PROMPT'].includes(key)) delete (env as NodeJS.ProcessEnv)[key]
  }
  return exec('git', ['-c', 'core.hooksPath=', '-c', 'core.fsmonitor=false', '-c', 'core.autocrlf=false', ...args], {
    cwd, env, shell: false, timeout: 30_000, maxBuffer: 8_000_000,
  })
}
/** Failed Git lookup is not enough: require its precise non-repository diagnosis and no ancestor markers. */
export async function workspaceMode(cwd: string, requireGitRoot = true): Promise<'git' | 'files'> {
  let root: string
  try { root = (await git(cwd, ['rev-parse', '--show-toplevel'])).stdout.trim() }
  catch (error) {
    const result = error as { code?: unknown; stderr?: string }
    if (result.code !== 128 || !result.stderr?.includes('not a git repository')) throw new Error('Git 身份无法确认，禁止降级为文件模式')
    let parent = cwd
    while (true) {
      const names = readdirSync(parent)
      if (names.some(n => n.toLowerCase() === '.git') || (names.includes('HEAD') && names.includes('objects') && names.includes('refs'))) {
        throw new Error('发现 Git 仓库标记但身份损坏或不适用，禁止文件模式降级')
      }
      const next = resolve(parent, '..')
      if (next === parent) break
      parent = next
    }
    return 'files'
  }
  if (requireGitRoot && await realpath(root) !== cwd) throw new Error(`工作目录不是 Git 仓库根目录：${root}`)
  return 'git'
}
export async function workspaceBaseline(cwd: string, beforeRead?: () => void): Promise<Pick<TaskWorkspace, 'mode' | 'base' | 'baseline' | 'gitBaseline'>> {
  if (await workspaceMode(cwd) === 'files') {
    beforeRead?.()
    return { mode: 'files', base: null, baseline: fileBaseline(cwd) }
  }
  return { base: await gitBase(cwd), gitBaseline: { hash: (await gitChanges(cwd)).hash } }
}
/** 只复制相对 HEAD 的既有改动，忽略的缓存、依赖和凭据不进入任务副本。 */
async function gitChanges(cwd: string) {
  const base = await gitBase(cwd)
  const changed = (await git(cwd, base ? ['diff', '--no-ext-diff', '--no-textconv', '--name-only', '-z', base] : ['ls-files', '-z'])).stdout
  const untracked = (await git(cwd, ['ls-files', '--others', '--exclude-standard', '-z'])).stdout
  const files: { path: string; content: string | null; mode?: number }[] = []
  let size = 0
  for (const path of [...new Set((changed + untracked).split('\0').filter(Boolean))].sort()) {
    const full = resolve(cwd, path)
    if (!within(cwd, full) || path.split('/').some(p => p.toLowerCase() === '.git')) throw new Error('既有改动路径越界')
    const stat = await lstat(full).catch((e: NodeJS.ErrnoException) => { if (e.code !== 'ENOENT') throw e })
    if (!stat) { files.push({ path, content: null }); continue }
    await plainDirectories(resolve(full, '..'))
    if (!stat.isFile() || stat.nlink !== 1 || stat.isSymbolicLink() || (size += stat.size) > 8_000_000) throw new Error('既有改动须为有界普通文本文件')
    const fd = openSync(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const opened = fstatSync(fd), bytes = Buffer.alloc(opened.size)
      if (!stableNode(stat, opened)) throw changedCopy()
      for (let offset = 0; offset < bytes.length;) {
        const count = readSync(fd, bytes, offset, bytes.length - offset, offset)
        if (!count) throw changedCopy()
        offset += count
      }
      if (readSync(fd, Buffer.alloc(1), 0, 1, bytes.length) || !stableNode(opened, fstatSync(fd))
        || !stableNode(opened, lstatSync(full)) || bytes.includes(0) || !Buffer.from(bytes.toString('utf8')).equals(bytes)) throw changedCopy()
      files.push({ path, content: bytes.toString('utf8'), mode: opened.mode & 0o777 })
    } finally { closeSync(fd) }
  }
  return { files, hash: createHash('sha256').update(JSON.stringify(files)).digest('hex') }
}
const baselineMarker = 'onenpc-baseline-tree'
export async function gitArtifactBase(cwd: string): Promise<string | undefined> {
  const marker = join(cwd, '.git', baselineMarker)
  const stat = await lstat(marker).catch((e: NodeJS.ErrnoException) => { if (e.code !== 'ENOENT') throw e })
  if (!stat) {
    // 独立交付引用可以存在于尚无 HEAD 的仓库；成果读取不把引用当 HEAD。
    const result = await git(cwd, ['rev-parse', '--verify', 'HEAD']).catch((error: { code?: number; stderr?: string }) => {
      if (error.code === 128 && error.stderr?.includes('Needed a single revision')) return undefined
      throw error
    })
    return result?.stdout.trim()
  }
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 65) throw new Error('任务基线树身份未知')
  const tree = await readFile(marker, 'utf8')
  if (!/^[0-9a-f]{40,64}$/.test(tree) || (await git(cwd, ['cat-file', '-t', tree])).stdout.trim() !== 'tree') throw new Error('任务基线树无效')
  return tree
}
export async function gitBase(cwd: string): Promise<string | null> {
  const result = await git(cwd, ['rev-parse', '--verify', 'HEAD']).catch(() => undefined)
  if (result) {
    const sha = result.stdout.trim()
    if (!/^[0-9a-f]{40,64}$/.test(sha)) throw new Error('Git 基线格式未知')
    return sha
  }
  // 只有确实无提交的空仓可按空基线处理，损坏 HEAD 不能降为新仓。
  const refs = await git(cwd, ['show-ref', '--head']).catch(error => {
    if (error.code === 1 && !error.stdout) return { stdout: '' }
    throw error
  })
  if (refs.stdout || !(await git(cwd, ['symbolic-ref', '-q', 'HEAD'])).stdout.trim()) throw new Error('Git 基线无法确认')
  return null
}
async function independentRepo(source: string, destination: string, base: string | null, checkout: boolean) {
  await mkdir(destination, { mode: 0o700 })
  await git(destination, ['init', '--quiet', '--template='])
  if (!base) return
  // fetch 走独立对象传输，不使用 clone --local、硬链接、alternates 或共享 commonDir。
  await git(destination, ['-c', 'protocol.file.allow=always', 'fetch', '--quiet', '--depth=1', '--no-tags', '--no-recurse-submodules', '--', source, base])
  const tree = (await git(destination, ['ls-tree', '-r', '-z', base])).stdout.split('\0').filter(Boolean)
  if (tree.some(line => !/^(100644|100755) blob /.test(line))) throw new Error('独立工作区暂不接收子模块或已跟踪软链接')
  if (checkout) await git(destination, ['checkout', '--quiet', '--detach', base])
  else {
    await git(destination, ['update-ref', 'HEAD', base])
    await git(destination, ['reset', '--quiet', '--mixed', base])
  }
}
function within(parent: string, path: string) {
  const part = relative(parent, path)
  return part === '' || (part !== '..' && !part.startsWith(`..${sep}`) && !isAbsolute(part))
}
async function plainDirectories(path: string, create = false) {
  const parent = resolve(path, '..')
  if (parent !== path) await plainDirectories(parent, create)
  if (create) await mkdir(path, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error })
  const stat = await lstat(path)
  if (!stat.isDirectory() || stat.isSymbolicLink() || await realpath(path) !== path) throw new Error('独立工作区祖先不是规范化普通目录')
}
/** 先由台账持久化 reserved；部分创建只保留现场，不在恢复时猜测领用。 */
export async function createTaskWorkspace(workspace: TaskWorkspace, beforeCopy?: () => void): Promise<TaskWorkspace> {
  if (workspace.mode === 'files') {
    if (await workspaceMode(workspace.source) !== 'files') throw new Error('文件模式来源已变为 Git，禁止继续')
    beforeCopy?.()
    return createFileWorkspace(workspace)
  }
  if (workspace.state !== 'reserved' || !isAbsolute(workspace.source) || !isAbsolute(workspace.cwd) || within(workspace.source, workspace.cwd)) throw new Error('独立工作区预留记录无效')
  if (await workspaceMode(workspace.source) !== 'git') throw new Error('普通目录需要显式文件模式及不可变文本基线，禁止伪装为空 Git 仓')
  await plainDirectories(resolve(workspace.cwd, '..'), true)
  await independentRepo(workspace.source, workspace.cwd, workspace.base, true)
  let baselineTree: string | undefined
  if (workspace.gitBaseline) {
    const snapshot = await gitChanges(workspace.source)
    if (snapshot.hash !== workspace.gitBaseline.hash || await gitBase(workspace.source) !== workspace.base) throw changedCopy()
    for (const file of snapshot.files) {
      const target = resolve(workspace.cwd, file.path)
      if (file.content === null) { await unlink(target).catch((e: NodeJS.ErrnoException) => { if (e.code !== 'ENOENT') throw e }); continue }
      await plainDirectories(resolve(target, '..'), true)
      await writeFile(target, file.content, { mode: 0o600 })
      await chmod(target, file.mode ?? 0o644)
    }
    if (snapshot.files.length) {
      await git(workspace.cwd, ['add', '-A'])
      baselineTree = (await git(workspace.cwd, ['write-tree'])).stdout.trim()
      await writeFile(join(workspace.cwd, '.git', baselineMarker), baselineTree, { flag: 'wx', mode: 0o600 })
    }
    if ((await gitChanges(workspace.source)).hash !== snapshot.hash) throw changedCopy()
  }
  const ready = { ...workspace, ...(baselineTree ? { baselineTree } : {}), state: 'ready' as const }
  await writeFile(resolve(workspace.cwd, '..', 'owner.json'), JSON.stringify(ready), { flag: 'wx', mode: 0o600 })
  return ready
}
export async function assertTaskWorkspace(workspace: TaskWorkspace) {
  if (workspace.mode === 'files') {
    if (await workspaceMode(workspace.source) !== 'files') throw new Error('文件模式来源 Git 身份已变化')
    assertFileWorkspace(workspace)
    return
  }
  if (workspace.state !== 'ready' || within(workspace.source, workspace.cwd)) throw new Error('独立工作区创建未确认，须核对保留现场')
  await plainDirectories(resolve(workspace.cwd, '..'))
  if (await realpath(workspace.cwd) !== workspace.cwd) throw new Error('独立工作区路径已变化')
  const file = resolve(workspace.cwd, '..', 'owner.json')
  const stat = await lstat(file)
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 16_384 || JSON.stringify(JSON.parse(await readFile(file, 'utf8'))) !== JSON.stringify(workspace)) {
    throw new Error('独立工作区所有权记录不匹配')
  }
  const location = await locate(workspace.cwd)
  if (location.commonDir !== await realpath(join(workspace.cwd, '.git')) || await gitBase(workspace.cwd) !== workspace.base) {
    throw new Error('独立工作区 Git 身份或基线已变化')
  }
  if (workspace.baselineTree && await gitArtifactBase(workspace.cwd) !== workspace.baselineTree) throw new Error('独立工作区任务基线树变化')
}
const changedCopy = () => new Error('验证输入身份或内容在复制/核验期间变化，禁止启动')
function stableNode(a: Stats, b: Stats) {
  return sameNode(a, b) && a.size === b.size && a.mode === b.mode && a.nlink === b.nlink
    && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs
}
/** Descriptor reads close the final-component symlink race, not same-UID ancestor ABA attacks. */
function scanVerificationTree(source: string, destination?: string) {
  const hash = createHash('sha256')
  const budget = { files: 0, bytes: 0, entries: 0 }
  const buffer = Buffer.alloc(64 * 1024)
  const walk = (path: string, target: string | undefined, prefix: string) => {
    const parent = lstatSync(path)
    if (!parent.isDirectory() || parent.isSymbolicLink() || realpathSync(path) !== path) throw changedCopy()
    for (const name of readdirSync(path).sort()) {
      if (name === '.git') continue
      if (++budget.entries > 40_000) throw new Error('验证副本超过目录容量边界')
      const from = join(path, name), to = target ? join(target, name) : undefined
      const key = prefix ? `${prefix}/${name}` : name
      const before = lstatSync(from)
      if (before.isDirectory() && !before.isSymbolicLink()) {
        hash.update(JSON.stringify(['directory', key]))
        if (to) mkdirSync(to, { mode: 0o700 })
        walk(from, to, key)
        if (!stableNode(before, lstatSync(from))) throw changedCopy()
        continue
      }
      if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1) throw new Error('验证副本拒绝软链接、硬链接及特殊文件')
      budget.files++; budget.bytes += before.size
      if (budget.files > 20_000 || budget.bytes > 256_000_000) throw new Error('验证副本超过容量边界')
      const fd = openSync(from, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      let output: number | undefined
      try {
        const opened = fstatSync(fd)
        if (!opened.isFile() || opened.nlink !== 1 || !stableNode(before, opened) || realpathSync(path) !== path) throw changedCopy()
        if (to) output = openSync(to, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
        const content = createHash('sha256')
        let position = 0
        while (position < opened.size) {
          const length = readSync(fd, buffer, 0, Math.min(buffer.length, opened.size - position), position)
          if (!length) throw changedCopy()
          content.update(buffer.subarray(0, length))
          if (output !== undefined) {
            let written = 0
            while (written < length) {
              const count = writeSync(output, buffer, written, length - written)
              if (!count) throw changedCopy()
              written += count
            }
          }
          position += length
        }
        if (readSync(fd, buffer, 0, 1, position) || !stableNode(opened, fstatSync(fd))
          || !stableNode(opened, lstatSync(from))) throw changedCopy()
        if (output !== undefined) fchmodSync(output, opened.mode & 0o777)
        hash.update(JSON.stringify(['file', key, opened.mode & 0o777, content.digest('hex')]))
      } finally {
        closeSync(fd)
        if (output !== undefined) closeSync(output)
      }
    }
    if (!stableNode(parent, lstatSync(path)) || realpathSync(path) !== path) throw changedCopy()
  }
  walk(source, destination, '')
  return hash.digest('hex')
}
export async function verificationTreeHash(source: string) {
  await plainDirectories(source)
  return scanVerificationTree(source)
}
/** 每条验证取得自己的完整现场副本，忽略规则不能隐藏未跟踪成果。 */
export async function verificationWorkspace(source: string, root: string) {
  if (!isAbsolute(source) || !isAbsolute(root) || resolve(source) !== source || resolve(root) !== root
    || within(source, root)) throw new Error('验证副本根目录与来源重叠或不是规范绝对路径')
  await plainDirectories(source)
  await plainDirectories(root, true)
  if (await workspaceMode(source) === 'files') {
    scanTextTree(source)
    const original = await verificationTreeHash(source)
    const home = await realpath(await mkdtemp(join(root, 'check-')))
    const copy = fileVerificationCopy(source, home)
    if (original !== await verificationTreeHash(source) || original !== await verificationTreeHash(copy.cwd)) throw changedCopy()
    return { ...copy, treeHash: original }
  }
  const base = await gitBase(source)
  const original = await verificationTreeHash(source)
  const home = await realpath(await mkdtemp(join(root, 'check-')))
  const cwd = join(home, 'repo')
  await independentRepo(source, cwd, base, false)
  const artifactBase = await gitArtifactBase(source)
  if (artifactBase && artifactBase !== base) {
    await git(cwd, ['-c', 'protocol.file.allow=always', 'fetch', '--quiet', '--no-tags', '--', source, artifactBase])
    await git(cwd, ['read-tree', artifactBase])
    await writeFile(join(cwd, '.git', baselineMarker), artifactBase, { flag: 'wx', mode: 0o600 })
  }
  const treeHash = scanVerificationTree(source, cwd)
  if (treeHash !== original || treeHash !== await verificationTreeHash(cwd)
    || original !== await verificationTreeHash(source) || base !== await gitBase(source)) throw changedCopy()
  const scratch = join(home, 'tmp')
  await mkdir(scratch, { mode: 0o700 })
  return { cwd, scratch, treeHash, base, mode: 'git' as const }
}
const directoryName = 'onenpc-workspace-lease'
const ownerName = 'owner.json'
const releaseName = '.release'
const overlap = () => new Error('工作区租约重叠或记录未知，拒绝抢占、覆盖或释放；请核对原持有者')
const sameNode = (a: Stats, b: Stats) => a.dev === b.dev && a.ino === b.ino
function nonempty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}
function directory(path: string): Stats {
  const stat = lstatSync(path)
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw overlap()
  return stat
}
function checkDirectory(path: string, original: Stats) {
  if (!sameNode(directory(path), original)) throw overlap()
}
async function locate(cwd: string): Promise<{ cwd: string; commonDir: string }> {
  if (!nonempty(cwd) || !isAbsolute(cwd)) throw new Error('工作区租约需要绝对 Git 工作目录')
  const canonical = await realpath(cwd)
  let output: string
  try {
    output = (await git(canonical, ['rev-parse', '--git-common-dir'])).stdout.replace(/\r?\n$/, '')
  } catch {
    throw new Error('工作区租约无法定位 Git 公共目录')
  }
  if (!output) throw new Error('工作区租约缺少 Git 公共目录')
  return { cwd: canonical, commonDir: await realpath(resolve(canonical, output)) }
}
function readOwner(path: string, stat: Stats, releasing = false): Owner {
  checkDirectory(path, stat)
  const names = readdirSync(path).sort()
  const expected = releasing ? [releaseName, ownerName].sort() : [ownerName]
  if (names.length !== expected.length || names.some((name, i) => name !== expected[i])) throw overlap()
  const file = join(path, ownerName)
  const before = lstatSync(file)
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || before.size > 16_384) throw overlap()
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  let value: unknown
  try {
    const opened = fstatSync(fd)
    if (!opened.isFile() || opened.nlink !== 1 || opened.size > 16_384 || !sameNode(before, opened)) throw overlap()
    value = JSON.parse(readFileSync(fd, 'utf8'))
    if (!sameNode(opened, lstatSync(file))) throw overlap()
  } finally { closeSync(fd) }
  checkDirectory(path, stat)
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw overlap()
  const data = value as Record<string, unknown>
  const keys = Object.keys(data).sort()
  if (keys.join(',') !== 'cwd,pid,taskId,time,token' ||
    !nonempty(data.cwd) || !isAbsolute(data.cwd) ||
    !nonempty(data.taskId) || !nonempty(data.token) ||
    typeof data.pid !== 'number' || !Number.isSafeInteger(data.pid) || data.pid <= 0 ||
    typeof data.time !== 'string' || !Number.isFinite(Date.parse(data.time))) throw overlap()
  return data as unknown as Owner
}
function owned(owner: Owner, lease: Pick<WorkspaceLease, 'taskId' | 'token'>) {
  if (owner.taskId !== lease.taskId || owner.token !== lease.token) throw overlap()
}
function removeOwnEmpty(path: string, stat: Stats) {
  try {
    checkDirectory(path, stat)
    rmdirSync(path)
  } catch {
    // An incomplete record stays locked; never recursively clean uncertain ownership.
  }
}

/** Cooperative repository-wide exclusion, not a filesystem or command sandbox. */
export async function workspaceOwner(cwd: string, options: FileLeaseOptions = {}): Promise<WorkspaceLease | undefined> {
  if (!nonempty(cwd) || !isAbsolute(cwd)) throw new Error('工作区租约需要绝对工作目录')
  const canonical = await realpath(cwd)
  if (await workspaceMode(canonical, false) === 'files') return fileWorkspaceOwner(canonical, options)
  const location = await locate(cwd)
  const path = join(location.commonDir, directoryName)
  const parent = directory(location.commonDir)
  let stat: Stats
  try { stat = directory(path) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      checkDirectory(location.commonDir, parent)
      return undefined
    }
    throw overlap()
  }
  const owner = readOwner(path, stat)
  checkDirectory(location.commonDir, parent)
  checkDirectory(path, stat)
  return { cwd: owner.cwd, commonDir: location.commonDir, taskId: owner.taskId, token: owner.token }
}

export async function claimWorkspace(cwd: string, taskId: string, token?: string, options: FileLeaseOptions = {}): Promise<WorkspaceLease> {
  if (!nonempty(taskId) || (token !== undefined && !nonempty(token))) throw new Error('工作区租约任务或令牌为空')
  if (!nonempty(cwd) || !isAbsolute(cwd)) throw new Error('工作区租约需要绝对工作目录')
  const canonical = await realpath(cwd)
  if (await workspaceMode(canonical, false) === 'files') return claimFileWorkspace(canonical, taskId, token, options)
  const location = await locate(cwd)
  const path = join(location.commonDir, directoryName)
  const lease = { ...location, taskId, token: token ?? randomUUID() }
  try {
    if (realpathSync(location.commonDir) !== location.commonDir) throw overlap()
    const parent = directory(location.commonDir)
    let created = false
    try {
      mkdirSync(path, { mode: 0o700 })
      created = true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
    checkDirectory(location.commonDir, parent)
    const stat = directory(path)
    if (!created) {
      const owner = readOwner(path, stat)
      if (token === undefined) throw overlap()
      owned(owner, lease)
      return { ...lease, cwd: owner.cwd }
    }
    // No awaits in the metadata critical section; other processes see unknown until complete.
    try {
      checkDirectory(path, stat)
      const fd = openSync(join(path, ownerName), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
      try {
        writeFileSync(fd, JSON.stringify({ cwd: lease.cwd, taskId, token: lease.token, pid: process.pid, time: new Date().toISOString() } satisfies Owner))
        fsyncSync(fd)
      } finally { closeSync(fd) }
      checkDirectory(location.commonDir, parent)
      checkDirectory(path, stat)
      owned(readOwner(path, stat), lease)
      return lease
    } catch (error) {
      removeOwnEmpty(path, stat)
      throw error
    }
  } catch {
    throw overlap()
  }
}

export async function releaseWorkspace(lease: WorkspaceLease): Promise<void> {
  if (lease.mode === 'files') {
    if (await workspaceMode(lease.cwd) !== 'files') throw overlap()
    releaseFileWorkspace(lease)
    return
  }
  if (!nonempty(lease.taskId) || !nonempty(lease.token) || !isAbsolute(lease.commonDir)) throw overlap()
  const location = await locate(lease.cwd)
  if (location.cwd !== lease.cwd || location.commonDir !== lease.commonDir) throw overlap()
  const path = join(lease.commonDir, directoryName)
  let guard: Stats | undefined
  let stat: Stats | undefined
  try {
    if (realpathSync(lease.commonDir) !== lease.commonDir) throw overlap()
    const parent = directory(lease.commonDir)
    try { stat = directory(path) } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    }
    const owner = readOwner(path, stat)
    owned(owner, lease)
    if (owner.cwd !== lease.cwd) throw overlap()
    mkdirSync(join(path, releaseName), { mode: 0o700 })
    guard = directory(join(path, releaseName))
    checkDirectory(lease.commonDir, parent)
    checkDirectory(path, stat)
    const current = readOwner(path, stat, true)
    owned(current, lease)
    if (current.cwd !== lease.cwd) throw overlap()
    unlinkSync(join(path, ownerName))
    checkDirectory(path, stat)
    checkDirectory(join(path, releaseName), guard)
    rmdirSync(join(path, releaseName))
    guard = undefined
    checkDirectory(lease.commonDir, parent)
    checkDirectory(path, stat)
    rmdirSync(path)
  } catch {
    throw overlap()
  } finally {
    if (guard && stat) {
      try { checkDirectory(path, stat); removeOwnEmpty(join(path, releaseName), guard) } catch { /* Preserve uncertain ownership. */ }
    }
  }
}
