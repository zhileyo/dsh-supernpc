import { createHash, randomUUID } from 'node:crypto'
import { constants, openSync, closeSync, fstatSync, lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { isAbsolute, join, resolve, posix } from 'node:path'
import type { Artifact, Attempt, Task, WriteRecord } from './domain.ts'
import { Store } from './store.ts'
import { capture } from './evidence.ts'
import { assertTaskWorkspace, git, type TaskWorkspace, type WorkspaceLease } from './workspace.ts'
import { deletedFileHash } from './scoped-files.ts'
import { assertFileLease, fileOriginals } from './file-workspace.ts'

export interface CompensationItem {
  path: string
  expectedHash: string
  expectedMode?: number
  restoreContent: string | null
  restoreMode?: number
  restoreHash: string | null
  state: 'pending' | 'restored' | 'blocked'
  observedContent?: string | null
  observedHash?: string | null
  observedMode?: number
  error?: string
}

export interface CompensationRun {
  id: string
  attemptId: string
  workspace: TaskWorkspace
  lease: WorkspaceLease
  beforeSnapshot: Artifact
  failureSnapshot: Artifact
  contractHash: string
  scope: string[]
  writes: WriteRecord[]
  items: CompensationItem[]
  state: 'pending' | 'unknown' | 'blocked' | 'completed'
  startedAt: string
  updatedAt: string
  error?: string
}

const busy = new WeakMap<Store, Set<string>>()
const digest = (value: string) => createHash('sha256').update(value).digest('hex')
const contentHash = (value: string | null) => value === null ? null : digest(value)
const validMode = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 0o777
const equal = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
const conflict = () => new Error('补偿合同、版本或当前归属已变化，拒绝覆盖')

function pathValid(path: string, directory = false) {
  const parts = (directory && path.endsWith('/') ? path.slice(0, -1) : path).split('/')
  return !!path && !isAbsolute(path) && !path.includes('\\') && !path.includes('\0')
    && !/^[a-z]:/i.test(path) && parts.every(p => !!p && p !== '..' && p.toLowerCase() !== '.git')
    && posix.normalize(path) !== '.'
}

function eligible(task: Task): Attempt {
  if (!['stopped', 'cancelled'].includes(task.status) || task.activeAttempt || task.activeValidation || task.activeDelivery) {
    throw new Error('补偿仅允许已停办或撤旨且无在途执行的任务')
  }
  const attempt = task.attempts.findLast(a => a.role === 'work')
  if (!attempt || !attempt.beforeSnapshot || task.artifacts.some(a => a.attemptId === attempt.id)
    || attempt.state !== 'settled' || attempt.termination !== 'confirmed' || !attempt.endAt
    || (!attempt.error && (!attempt.stopReason || attempt.stopReason === 'completed') && task.status !== 'cancelled')
    || (attempt.consumed && !task.compensation)) {
    throw new Error('最新施工未确认失败终止、已被成果接受或缺少开工快照')
  }
  if (digest(JSON.stringify({ files: attempt.beforeSnapshot.files, diff: attempt.beforeSnapshot.diff })) !== attempt.beforeSnapshot.hash) {
    throw new Error('开工快照正文与不可变哈希不一致')
  }
  if (!task.workspace || !task.workspaceLease || task.workspace.state !== 'ready'
    || task.workspace.taskId !== task.id || task.workspaceLease.taskId !== task.id
    || task.workspaceLease.cwd !== task.workspace.source || task.workspaceToken !== task.workspaceLease.token
    || attempt.cwd !== task.workspace.cwd || task.cwd !== task.workspace.source) {
    throw new Error('补偿工作区和租约不具备精确任务所有权')
  }
  if (!task.plan || task.plan.kind !== 'change' || !task.plan.scope.length
    || task.plan.scope.some(s => !pathValid(s, true))) throw new Error('补偿范围合同无效')
  return attempt
}

function contract(task: Task, attempt: Attempt) {
  const { consumed: _consumed, ...identity } = attempt
  return digest(JSON.stringify({ workspace: task.workspace, lease: task.workspaceLease,
    token: task.workspaceToken, plan: task.plan, attempt: identity,
    writes: (task.writes ?? []).filter(w => w.attemptId === attempt.id) }))
}

function assertLease(lease: WorkspaceLease) {
  if (lease.mode === 'files') { assertFileLease(lease); return }
  const failure = () => new Error('补偿租约所有权未确认，保留租约')
  if (!isAbsolute(lease.cwd) || !isAbsolute(lease.commonDir)
    || realpathSync(lease.cwd) !== lease.cwd || realpathSync(lease.commonDir) !== lease.commonDir
    || realpathSync(join(lease.cwd, '.git')) !== lease.commonDir) throw failure()
  const directory = join(lease.commonDir, 'onenpc-workspace-lease')
  const before = lstatSync(directory)
  if (!before.isDirectory() || before.isSymbolicLink() || realpathSync(directory) !== directory
    || !equal(readdirSync(directory).sort(), ['owner.json'])) throw failure()
  const file = join(directory, 'owner.json')
  const node = lstatSync(file)
  if (!node.isFile() || node.nlink !== 1 || node.size > 16_384) throw failure()
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 16_384 || stat.dev !== node.dev || stat.ino !== node.ino) throw failure()
    const owner = JSON.parse(readFileSync(fd, 'utf8')) as Record<string, unknown>
    if (!equal(Object.keys(owner).sort(), ['cwd', 'pid', 'taskId', 'time', 'token'])
      || owner.cwd !== lease.cwd || owner.taskId !== lease.taskId || owner.token !== lease.token
      || !Number.isSafeInteger(owner.pid) || (owner.pid as number) <= 0
      || typeof owner.time !== 'string' || !Number.isFinite(Date.parse(owner.time))) throw failure()
    const after = lstatSync(file), parent = lstatSync(directory)
    if (after.dev !== stat.dev || after.ino !== stat.ino || after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs
      || parent.dev !== before.dev || parent.ino !== before.ino
      || !equal(readdirSync(directory).sort(), ['owner.json'])) throw failure()
  } finally { closeSync(fd) }
}

async function guard(store: Store, task: Task, expectedContract?: string) {
  if (store.get(task.id).revision !== task.revision) throw conflict()
  const attempt = eligible(task)
  if (expectedContract && contract(task, attempt) !== expectedContract) throw conflict()
  await assertTaskWorkspace(task.workspace!)
  assertLease(task.workspaceLease!)
  if (store.get(task.id).revision !== task.revision) throw conflict()
}

// Read-only observation; filesystem mutation and its final CAS belong to the controlled adapter.
function observe(workspace: TaskWorkspace, path: string) {
  if (!pathValid(path)) throw new Error('补偿路径不规范')
  const full = join(workspace.cwd, path)
  let parent = resolve(full, '..')
  while (true) {
    const stat = lstatSync(parent)
    if (!stat.isDirectory() || stat.isSymbolicLink() || realpathSync(parent) !== parent) throw new Error('补偿路径祖先不安全')
    if (parent === workspace.cwd) break
    parent = resolve(parent, '..')
  }
  let before
  try { before = lstatSync(full) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { content: null, hash: null, mode: undefined }
    throw error
  }
  if (!before.isFile() || before.nlink !== 1 || before.size > 2_000_000) throw new Error('补偿拒绝链接、特殊文件或超大正文')
  const fd = openSync(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const opened = fstatSync(fd)
    if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== before.dev || opened.ino !== before.ino) throw new Error('补偿读取身份变化')
    const bytes = readFileSync(fd)
    const after = lstatSync(full), settled = fstatSync(fd)
    if (after.dev !== opened.dev || after.ino !== opened.ino || settled.size !== opened.size
      || after.mtimeMs !== opened.mtimeMs || after.ctimeMs !== opened.ctimeMs
      || settled.mtimeMs !== opened.mtimeMs || settled.ctimeMs !== opened.ctimeMs
      || bytes.includes(0) || !Buffer.from(bytes.toString('utf8')).equals(bytes)) throw new Error('补偿正文变化或不可无损恢复')
    const content = bytes.toString('utf8')
    return { content, hash: contentHash(content), mode: opened.mode & 0o777 }
  } finally { closeSync(fd) }
}

async function prepare(task: Task, attempt: Attempt): Promise<CompensationItem[]> {
  const writes = (task.writes ?? []).filter(w => w.attemptId === attempt.id).map(w => ({
    ...w, path: pathValid(w.path) ? posix.normalize(w.path) : w.path,
  }))
  const scope = task.plan!.scope.map(s => posix.normalize(s))
  if (!writes.length || new Set(writes.map(w => w.id)).size !== writes.length
    || writes.some(w => w.state !== 'written' || !pathValid(w.path)
      || !scope.some(s => w.path === s || (s.endsWith('/') && w.path.startsWith(s))))) {
    throw new Error('施工写入链未知、不连续或路径越界，拒绝自动补偿')
  }
  const result: CompensationItem[] = []
  const originals = task.workspace!.mode === 'files' ? fileOriginals(task.workspace!.cwd) : undefined
  for (const path of [...new Set(writes.map(w => w.path))]) {
    const records = writes.filter(w => w.path === path)
    const first = records[0]!
    if (first.beforeContent === undefined || contentHash(first.beforeContent) !== first.beforeHash
      || (first.beforeContent !== null && !validMode(first.beforeMode))
      || (first.beforeContent === null && first.beforeMode !== undefined)) {
      throw new Error(`施工原正文或恢复权限缺失：${path}`)
    }
    const previous = attempt.beforeSnapshot!.files.find(f => f.path === path)
    const original = previous ? previous.content
      : task.workspace!.mode === 'files' ? originals?.get(path)?.content ?? null
      : (task.workspace!.baselineTree ?? task.workspace!.base) ? (await git(task.workspace!.cwd, ['show', `${task.workspace!.baselineTree ?? task.workspace!.base}:${path}`]).catch(() => undefined))?.stdout ?? null : null
    if (contentHash(original) !== first.beforeHash) throw new Error(`施工原文与不可变开工快照不一致：${path}`)
    if (task.workspace!.mode === 'files') {
      const mode = previous ? previous.mode ?? undefined : originals?.get(path)?.mode
      if (first.beforeMode !== mode) throw new Error(`施工原模式与不可变基线不一致：${path}`)
    }
    let expected: string | null = first.beforeHash
    let expectedMode = first.beforeMode
    for (const record of records) {
      if (record.beforeContent === undefined || contentHash(record.beforeContent) !== record.beforeHash
        || record.beforeHash !== expected || record.beforeMode !== expectedMode
        || (expected === null ? record.beforeMode !== undefined : !validMode(record.beforeMode))
        || (record.afterHash === deletedFileHash ? record.afterMode !== null
          : !/^[0-9a-f]{64}$/.test(record.afterHash) || !validMode(record.afterMode))) {
        throw new Error(`施工正文或模式写入链缺失、不连续：${path}`)
      }
      expected = record.afterHash === deletedFileHash ? null : record.afterHash
      expectedMode = record.afterMode === null ? undefined : record.afterMode
    }
    result.push({ path, expectedHash: expected ?? deletedFileHash, expectedMode, restoreContent: first.beforeContent,
      restoreMode: first.beforeContent === null ? undefined : first.beforeMode, restoreHash: first.beforeHash, state: 'pending' })
  }
  return result
}

function observation(item: CompensationItem, value: ReturnType<typeof observe>) {
  return { ...item, observedContent: value.content, observedHash: value.hash, observedMode: value.mode }
}
function restored(item: CompensationItem, value: ReturnType<typeof observe>) {
  return value.hash === item.restoreHash && (item.restoreContent === null || value.mode === item.restoreMode)
}

export async function compensateFailure(
  store: Store, id: string,
  apply: (workspace: TaskWorkspace, item: CompensationItem) => Promise<void>,
): Promise<Task> {
  let active = busy.get(store)
  if (!active) { active = new Set(); busy.set(store, active) }
  if (active.has(id)) throw new Error('同一任务补偿已在途')
  active.add(id)
  try {
    let task = store.get(id)
    const attempt = eligible(task)
    const fingerprint = contract(task, attempt)
    await guard(store, task, fingerprint)
    const proposed = await prepare(task, attempt)
    await guard(store, task, fingerprint)
    let run = task.compensation
    const resuming = !!run
    if (run) {
      if (run.contractHash !== fingerprint || run.attemptId !== attempt.id
        || run.failureSnapshot.attemptId !== attempt.id
        || digest(JSON.stringify({ files: run.failureSnapshot.files, diff: run.failureSnapshot.diff })) !== run.failureSnapshot.hash
        || !equal(run.workspace, task.workspace) || !equal(run.lease, task.workspaceLease)
        || !equal(run.beforeSnapshot, attempt.beforeSnapshot) || !equal(run.writes, (task.writes ?? []).filter(w => w.attemptId === attempt.id))
        || !equal(run.scope, task.plan!.scope) || run.items.length !== proposed.length
        || run.items.some((item, index) => {
          const wanted = proposed[index]!
          return item.path !== wanted.path || item.expectedHash !== wanted.expectedHash || item.expectedMode !== wanted.expectedMode || item.restoreHash !== wanted.restoreHash
            || item.restoreContent !== wanted.restoreContent || item.restoreMode !== wanted.restoreMode
            || !['pending', 'restored', 'blocked'].includes(item.state)
        })) throw conflict()
      if (run.state === 'completed') return task
    } else {
      const failureSnapshot = await capture(task.workspace!.cwd, undefined, attempt.id)
      await guard(store, task, fingerprint)
      const now = new Date().toISOString()
      run = { id: randomUUID(), attemptId: attempt.id, workspace: task.workspace!, lease: task.workspaceLease!,
        beforeSnapshot: attempt.beforeSnapshot!, failureSnapshot, contractHash: fingerprint,
        scope: [...task.plan!.scope], writes: (task.writes ?? []).filter(w => w.attemptId === attempt.id),
        items: proposed, state: 'pending', startedAt: now, updatedAt: now }
      task = store.save({ ...task, compensation: run, workspaceAttributed: false,
        attempts: task.attempts.map(a => a.id === attempt.id ? { ...a, consumed: true } : a) },
      'compensation-start', run.attemptId)
    }
    let saveFailed = false
    const save = (next: CompensationRun, kind: string, detail: string) => {
      try {
        task = store.save({ ...task, compensation: { ...next, updatedAt: new Date().toISOString() } }, kind, detail)
      } catch (error) { saveFailed = true; throw error }
      run = task.compensation!
    }
    for (let index = 0; index < run.items.length; index++) {
      let item = run.items[index]!
      if (item.state === 'blocked') continue
      await guard(store, task, fingerprint)
      try {
        const current = observe(run.workspace, item.path)
        if ((resuming || item.state === 'restored' || item.expectedHash === deletedFileHash && item.restoreContent === null) && restored(item, current)) {
          item = { ...observation(item, current), state: 'restored', error: undefined }
        } else if (item.state === 'restored' || current.hash !== (item.expectedHash === deletedFileHash ? null : item.expectedHash)
          || current.mode !== item.expectedMode) {
          item = { ...observation(item, current), state: 'blocked', error: '现场与恢复 CAS 合同不一致，保留外部变化' }
        } else {
          item = { ...observation(item, current), state: 'pending' }
          const items = [...run.items]; items[index] = item
          save({ ...run, items, state: 'pending', error: undefined }, 'compensation-intent', item.path)
          await guard(store, task, fingerprint)
          await apply(structuredClone(run.workspace), structuredClone(item))
          await guard(store, task, fingerprint)
          const after = observe(run.workspace, item.path)
          item = { ...observation(item, after), state: restored(item, after) ? 'restored' : 'blocked',
            error: restored(item, after) ? undefined : 'adapter 返回后未取得精确恢复证据' }
        }
        await guard(store, task, fingerprint)
        const items = [...run.items]; items[index] = item
        save({ ...run, items }, `compensation-${item.state}`, item.path)
      } catch (error) {
        if (saveFailed) throw error
        // Do not overwrite concurrent task updates, including updates made inside the adapter.
        await guard(store, task, fingerprint)
        save({ ...run, state: 'unknown', error: error instanceof Error ? error.message : String(error) },
          'compensation-unknown', item.path)
        return task
      }
    }
    await guard(store, task, fingerprint)
    try {
      const snapshot = await capture(run.workspace.cwd, undefined, run.attemptId)
      await guard(store, task, fingerprint)
      for (let index = 0; index < run.items.length; index++) {
        const item = run.items[index]!
        if (item.state !== 'restored') continue
        const current = observe(run.workspace, item.path)
        if (!restored(item, current)) {
          const items = [...run.items]
          items[index] = { ...observation(item, current), state: 'blocked', error: '最终核对发现外部路径变化' }
          save({ ...run, items }, 'compensation-blocked', item.path)
        }
      }
      const filesSnapshotMatches = run.workspace.mode !== 'files' || snapshot.hash === run.beforeSnapshot.hash
      const complete = run.items.every(item => item.state === 'restored') && filesSnapshotMatches
      task = store.save({ ...task, compensation: { ...run, state: complete ? 'completed' : 'blocked',
        updatedAt: new Date().toISOString(), error: filesSnapshotMatches ? undefined : '文本正文已恢复，但目录或其他现场变化缺少恢复合同，保留租约' }, workspaceSnapshot: snapshot,
        attributionHash: snapshot.hash, workspaceAttributed: complete && snapshot.hash === run.beforeSnapshot.hash,
        attempts: task.attempts.map(a => a.id === run!.attemptId ? { ...a, consumed: true } : a) },
      'compensation-finished', complete ? '逐路径恢复已核验' : '部分路径阻塞，保留现场与租约')
      return task
    } catch (error) {
      await guard(store, task, fingerprint)
      save({ ...run, state: 'unknown', error: error instanceof Error ? error.message : String(error) },
        'compensation-unknown', '最终现场取证未完成')
      return task
    }
  } finally { active.delete(id) }
}
