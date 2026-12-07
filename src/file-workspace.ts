import { createHash, randomUUID } from 'node:crypto'
import { constants, closeSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync,
  readSync, readdirSync, realpathSync, rmdirSync, unlinkSync, writeFileSync, chmodSync } from 'node:fs'
import type { Stats } from 'node:fs'
import { userInfo } from 'node:os'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { Artifact } from './domain.ts'
import type { TaskWorkspace, WorkspaceLease } from './workspace.ts'

export interface FileBaseline { hash: string; sourceIdentity: string }
export interface TextFile { path: string; content: string; mode: number }
interface TextTree { files: TextFile[]; directories: string[] }
export interface FileLeaseOptions { fileLeaseRoot?: string }
const fail = () => new Error('文件工作区身份、基线或租约未知，拒绝恢复或释放')
const overlap = () => new Error('文件工作区租约重叠或记录未知，拒绝抢占或释放')
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const stable = (a: Stats, b: Stats) => a.dev === b.dev && a.ino === b.ino && a.size === b.size
  && a.mode === b.mode && a.nlink === b.nlink && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs
export function fileWithin(parent: string, child: string) {
  const part = relative(parent, child)
  return part === '' || (part !== '..' && !part.startsWith(`..${sep}`) && !isAbsolute(part))
}
export function plainFileDirectory(path: string, create = false): Stats {
  if (!isAbsolute(path) || resolve(path) !== path) throw fail()
  const parent = resolve(path, '..')
  if (parent !== path) plainFileDirectory(parent, create)
  if (create) {
    try { mkdirSync(path, { mode: 0o700 }) } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e }
  }
  const stat = lstatSync(path)
  if (!stat.isDirectory() || stat.isSymbolicLink() || realpathSync(path) !== path) throw fail()
  return stat
}
export function directoryIdentity(path: string) {
  const stat = plainFileDirectory(path)
  return `${stat.dev}:${stat.ino}`
}
function text(path: string, max = 2_000_000) {
  const before = lstatSync(path)
  if (!before.isFile() || before.nlink !== 1 || before.isSymbolicLink() || before.size > max) throw fail()
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const opened = fstatSync(fd)
    if (!stable(before, opened)) throw fail()
    const bytes = Buffer.alloc(opened.size)
    for (let offset = 0; offset < bytes.length;) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, offset)
      if (!count) throw fail()
      offset += count
    }
    if (readSync(fd, Buffer.alloc(1), 0, 1, bytes.length) || !stable(opened, fstatSync(fd)) || !stable(opened, lstatSync(path))
      || bytes.includes(0) || !Buffer.from(bytes.toString('utf8')).equals(bytes)) throw fail()
    return { content: bytes.toString('utf8'), mode: opened.mode & 0o777 }
  } finally { closeSync(fd) }
}
/** Full authorized text snapshot; no ignore rules, links, binary or nested repositories. */
export function scanTextTree(cwd: string): TextTree {
  plainFileDirectory(cwd)
  const files: TextFile[] = [], directories: string[] = []
  let bytes = 0, entries = 0
  const walk = (path: string, prefix: string) => {
    const before = plainFileDirectory(path)
    const names = readdirSync(path).sort()
    if (names.includes('HEAD') && names.includes('objects') && names.includes('refs')) throw new Error('文件模式拒绝嵌套裸 Git 仓库')
    for (const name of names) {
      if (name.toLowerCase() === '.git' || name.includes('\\')) throw new Error('文件模式拒绝 Git 元数据或不规范路径')
      if (++entries > 20_000) throw new Error('文件基线超过目录容量边界')
      const full = join(path, name), key = prefix ? `${prefix}/${name}` : name
      const stat = lstatSync(full)
      if (stat.isDirectory() && !stat.isSymbolicLink()) {
        directories.push(key); walk(full, key)
      } else {
        bytes += stat.size
        if (bytes > 2_000_000) throw new Error('文件基线超过正文容量边界')
        files.push({ path: key, ...text(full) })
      }
    }
    if (!stable(before, lstatSync(path))) throw fail()
  }
  walk(cwd, '')
  return { files, directories }
}
export function fileBaseline(cwd: string): FileBaseline {
  return { hash: digest(scanTextTree(cwd)), sourceIdentity: directoryIdentity(cwd) }
}
function persist(path: string, value: unknown, mode = 0o600) {
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, mode)
  try { writeFileSync(fd, JSON.stringify(value)); fsyncSync(fd) } finally { closeSync(fd) }
}
function copyTree(tree: TextTree, cwd: string) {
  mkdirSync(cwd, { mode: 0o700 })
  for (const path of tree.directories) mkdirSync(join(cwd, path), { mode: 0o700 })
  for (const file of tree.files) {
    writeFileSync(join(cwd, file.path), file.content, { flag: 'wx', mode: 0o600 })
    chmodSync(join(cwd, file.path), file.mode)
  }
}
function baselineTree(workspace: TaskWorkspace): TextTree {
  if (!workspace.baseline || workspace.mode !== 'files' || workspace.base !== null) throw fail()
  const value = JSON.parse(text(join(workspace.cwd, '..', 'baseline.json'), 12_100_000).content) as TextTree
  if (digest(value) !== workspace.baseline.hash) throw new Error('文件不可变基线已变化或缺失')
  return value
}
export function createFileWorkspace(workspace: TaskWorkspace): TaskWorkspace {
  if (workspace.state !== 'reserved' || !workspace.baseline || fileWithin(workspace.source, workspace.cwd)
    || fileWithin(workspace.cwd, workspace.source)) throw fail()
  plainFileDirectory(resolve(workspace.cwd, '..'), true)
  const tree = scanTextTree(workspace.source)
  if (digest(tree) !== workspace.baseline.hash || directoryIdentity(workspace.source) !== workspace.baseline.sourceIdentity) throw fail()
  persist(join(workspace.cwd, '..', 'baseline.json'), tree, 0o400)
  copyTree(tree, workspace.cwd)
  if (digest(scanTextTree(workspace.cwd)) !== workspace.baseline.hash
    || digest(scanTextTree(workspace.source)) !== workspace.baseline.hash
    || directoryIdentity(workspace.source) !== workspace.baseline.sourceIdentity) throw fail()
  const ready = { ...workspace, identity: directoryIdentity(workspace.cwd), state: 'ready' as const }
  persist(join(workspace.cwd, '..', 'owner.json'), ready)
  return ready
}
export function assertFileWorkspace(workspace: TaskWorkspace) {
  if (workspace.state !== 'ready' || fileWithin(workspace.source, workspace.cwd) || fileWithin(workspace.cwd, workspace.source)
    || directoryIdentity(workspace.source) !== workspace.baseline?.sourceIdentity) throw fail()
  if (directoryIdentity(workspace.cwd) !== workspace.identity) throw fail()
  const owner = JSON.parse(text(join(workspace.cwd, '..', 'owner.json'), 16_384).content)
  if (JSON.stringify(owner) !== JSON.stringify(workspace)) throw fail()
  baselineTree(workspace)
}
export function fileWorkspaceAt(cwd: string): TaskWorkspace {
  plainFileDirectory(cwd)
  const workspace = JSON.parse(text(join(cwd, '..', 'owner.json'), 16_384).content) as TaskWorkspace
  if (workspace.cwd !== cwd || workspace.mode !== 'files') throw fail()
  assertFileWorkspace(workspace)
  return workspace
}
export function fileOriginals(cwd: string): ReadonlyMap<string, TextFile> {
  return new Map(baselineTree(fileWorkspaceAt(cwd)).files.map(f => [f.path, f]))
}
export function captureFiles(cwd: string, scope: string[] | undefined, attemptId: string): Artifact {
  const workspace = fileWorkspaceAt(cwd), baseline = baselineTree(workspace), current = scanTextTree(cwd)
  const originals = new Map(baseline.files.map(f => [f.path, f]))
  const results = new Map(current.files.map(f => [f.path, f]))
  const paths = [...new Set([...baseline.files, ...current.files].map(f => f.path))].sort()
  const files: Artifact['files'] = []
  for (const path of paths) {
    const before = originals.get(path), after = results.get(path)
    if (before?.content === after?.content && before?.mode === after?.mode) continue
    if (scope && !scope.some(s => path === s || (s.endsWith('/') && path.startsWith(s)))) throw new Error(`发现范围外改动：${path}`)
    files.push({ path, content: after?.content ?? null, mode: after?.mode ?? null })
  }
  // Directory and permission changes are evidence too; empty directories cannot disappear invisibly.
  const diff = JSON.stringify({ mode: 'files', baseline: workspace.baseline!.hash,
    directories: current.directories, modes: current.files.map(f => [f.path, f.mode]) })
  return { id: randomUUID(), attemptId, files, diff, hash: digest({ files, diff }) }
}
export function fileVerificationCopy(source: string, home: string) {
  const workspace = fileWorkspaceAt(source), tree = scanTextTree(source)
  const cwd = join(home, 'repo')
  copyTree(tree, cwd)
  persist(join(home, 'baseline.json'), baselineTree(workspace), 0o400)
  persist(join(home, 'owner.json'), { ...workspace, cwd, identity: directoryIdentity(cwd) })
  if (digest(tree) !== digest(scanTextTree(source)) || digest(tree) !== digest(scanTextTree(cwd))) throw fail()
  const scratch = join(home, 'tmp')
  mkdirSync(scratch, { mode: 0o700 })
  return { cwd, scratch, base: null, mode: 'files' as const }
}

interface FileOwner extends WorkspaceLease { mode: 'files'; sourceIdentity: string }
export function defaultFileLeaseRoot() {
  if (typeof process.getuid !== 'function') throw new Error('文件租约需要同 UID 管理员固定目录；当前平台尚未支持')
  return join(realpathSync(userInfo().homedir), '.onenpc-file-leases')
}
function leaseRoot(options: FileLeaseOptions) {
  // Independent of DSH_HOME and temporary-directory environment overrides.
  return options.fileLeaseRoot ?? defaultFileLeaseRoot()
}
function separateLeaseRoot(cwd: string, options: FileLeaseOptions) {
  const root = leaseRoot(options)
  if (!isAbsolute(root) || resolve(root) !== root || fileWithin(cwd, root) || fileWithin(root, cwd)) throw overlap()
  return root
}
function withRegistry<T>(root: string, fn: () => T): T {
  const parent = plainFileDirectory(root, true)
  if (typeof process.getuid !== 'function' || parent.uid !== process.getuid() || (parent.mode & 0o077)) throw overlap()
  const guard = join(root, '.guard')
  try { mkdirSync(guard, { mode: 0o700 }) } catch { throw overlap() }
  const identity = directoryIdentity(guard)
  try {
    if (directoryIdentity(root) !== `${parent.dev}:${parent.ino}`) throw overlap()
    return fn()
  } finally {
    if (directoryIdentity(root) !== `${parent.dev}:${parent.ino}` || directoryIdentity(guard) !== identity) throw overlap()
    rmdirSync(guard)
  }
}
function owners(root: string): { path: string; owner: FileOwner }[] {
  return readdirSync(root).filter(n => n !== '.guard').map(name => {
    if (!/^[a-f0-9]{64}\.json$/.test(name)) throw overlap()
    const path = join(root, name), owner = JSON.parse(text(path, 16_384).content) as FileOwner
    if (!owner || typeof owner !== 'object' || Array.isArray(owner)
      || Object.keys(owner).sort().join(',') !== 'commonDir,cwd,mode,sourceIdentity,taskId,token'
      || owner.mode !== 'files' || owner.commonDir !== root
      || typeof owner.taskId !== 'string' || !owner.taskId.trim() || typeof owner.token !== 'string' || !owner.token.trim()
      || typeof owner.cwd !== 'string'
      || !isAbsolute(owner.cwd) || directoryIdentity(owner.cwd) !== owner.sourceIdentity
      || name !== `${digest(owner.cwd)}.json`) throw overlap()
    return { path, owner }
  })
}
function publicLease(owner: FileOwner): WorkspaceLease {
  return { cwd: owner.cwd, commonDir: owner.commonDir, taskId: owner.taskId, token: owner.token,
    mode: 'files', sourceIdentity: owner.sourceIdentity }
}
export function fileWorkspaceOwner(cwd: string, options: FileLeaseOptions): WorkspaceLease | undefined {
  const root = separateLeaseRoot(cwd, options)
  return withRegistry(root, () => {
    const found = owners(root).filter(({ owner }) => fileWithin(cwd, owner.cwd) || fileWithin(owner.cwd, cwd))
    if (found.length > 1) throw overlap()
    return found[0] ? publicLease(found[0].owner) : undefined
  })
}
export function claimFileWorkspace(cwd: string, taskId: string, token: string | undefined, options: FileLeaseOptions): WorkspaceLease {
  const root = separateLeaseRoot(cwd, options)
  return withRegistry(root, () => {
    const identity = directoryIdentity(cwd)
    const found = owners(root).filter(({ owner }) => fileWithin(cwd, owner.cwd) || fileWithin(owner.cwd, cwd))
    if (found.length) {
      const owner = found[0]!.owner
      if (found.length !== 1 || owner.cwd !== cwd || owner.taskId !== taskId || token === undefined || owner.token !== token) throw overlap()
      return publicLease(owner)
    }
    const owner: FileOwner = { cwd, commonDir: root, taskId, token: token ?? randomUUID(), mode: 'files', sourceIdentity: identity }
    persist(join(root, `${digest(cwd)}.json`), owner)
    return publicLease(owner)
  })
}
export function releaseFileWorkspace(lease: WorkspaceLease) {
  withRegistry(lease.commonDir, () => {
    if (directoryIdentity(lease.cwd) !== lease.sourceIdentity) throw overlap()
    const records = owners(lease.commonDir), found = records.find(({ owner }) => owner.cwd === lease.cwd)
    if (!found) return
    if (JSON.stringify(publicLease(found.owner)) !== JSON.stringify(lease)) throw overlap()
    unlinkSync(found.path)
  })
}
export function assertFileLease(lease: WorkspaceLease) {
  const current = fileWorkspaceOwner(lease.cwd, { fileLeaseRoot: lease.commonDir })
  if (JSON.stringify(current) !== JSON.stringify(lease)) throw overlap()
}
