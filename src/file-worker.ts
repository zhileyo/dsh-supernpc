import { constants, lstatSync, realpathSync, mkdirSync, openSync, closeSync, fstatSync, readFileSync, readSync, writeSync, ftruncateSync, fsyncSync, fchmodSync, unlinkSync } from 'node:fs'
import { resolve, dirname, relative, isAbsolute, sep } from 'node:path'
import { createHash } from 'node:crypto'
import type { ScopedFileRequest, ScopedFileResult } from './scoped-files.ts'
import type { Stats } from 'node:fs'

const digest = (value: string | Buffer | null) => value === null ? null : createHash('sha256').update(value).digest('hex')
const same = (a: { dev: number; ino: number }, b: { dev: number; ino: number }) => a.dev === b.dev && a.ino === b.ino
const fail = () => new Error('范围文件边界不是普通文件、含链接或版本已变化，拒绝读写')
const missing = (error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error }
function readBytes(fd: number, size: number) {
  const buffer = Buffer.alloc(size)
  let offset = 0
  while (offset < size) {
    const count = readSync(fd, buffer, offset, size - offset, offset)
    if (!count) throw fail()
    offset += count
  }
  if (readSync(fd, Buffer.alloc(1), 0, 1, offset)) throw fail()
  if (buffer.includes(0) || !Buffer.from(buffer.toString('utf8'), 'utf8').equals(buffer)) throw fail()
  return buffer
}

function operate(input: ScopedFileRequest): ScopedFileResult {
  if (!['read', 'write', 'delete', 'restore'].includes(input.action) || !isAbsolute(input.cwd)
    || typeof input.path !== 'string' || !input.path || isAbsolute(input.path)
    || input.path.includes('\\') || input.path.includes('\0') || input.path.split('/').some(p => p === '..' || p.toLowerCase() === '.git')) throw fail()
  const requestedRoot = lstatSync(input.cwd)
  if (!requestedRoot.isDirectory() || requestedRoot.isSymbolicLink()) throw fail()
  const root = realpathSync(input.cwd)
  const rootNode = lstatSync(root)
  if (!rootNode.isDirectory() || !same(requestedRoot, rootNode)) throw fail()
  const full = resolve(root, input.path)
  const path = relative(root, full)
  if (!path || path.startsWith(`..${sep}`) || isAbsolute(path)
    || !Array.isArray(input.scope) || !input.scope.some(scope => {
      const normalized = relative(root, resolve(root, scope))
      return normalized && (path === normalized || scope.endsWith('/') && path.startsWith(`${normalized}${sep}`))
    })) throw fail()
  // 与 scoped-files.deletedFileHash 保持同一合同；可信 worker 不运行宿主模块。
  if (input.expectedHash === 'npc:deleted:v1') {
    if (input.action !== 'restore' || typeof input.content !== 'string' || input.expectedMode !== undefined
      || input.restoreMode === undefined) throw fail()
    input = { ...input, expectedHash: null }
  }
  if (input.action !== 'read' && input.expectedHash !== null && !/^[a-f0-9]{64}$/.test(input.expectedHash ?? '')) throw fail()
  if (input.action === 'delete' && (input.expectedHash === null || input.expectedMode === undefined
    || input.content !== undefined || input.restoreMode !== undefined)) throw fail()
  if (input.action !== 'read' && input.action !== 'delete' && input.content !== null && (typeof input.content !== 'string'
    || Buffer.byteLength(input.content) > 1_000_000 || input.content.includes('\0')
    || Buffer.from(input.content, 'utf8').toString('utf8') !== input.content)) throw fail()
  if (input.action === 'write' && input.content === null) throw fail()
  for (const mode of [input.restoreMode, input.expectedMode]) {
    if (mode !== undefined && (!Number.isInteger(mode) || mode < 0 || mode > 0o777)) throw fail()
  }
  const parents: { path: string; node: Stats }[] = [{ path: root, node: rootNode }]
  let cursor = root
  for (const part of path.split(sep).slice(0, -1)) {
    cursor = resolve(cursor, part)
    let stat = (() => { try { return lstatSync(cursor) } catch (error) { missing(error as NodeJS.ErrnoException); return undefined } })()
    if (!stat) {
      if (input.action === 'delete') throw fail()
      if (input.action === 'read' || input.action === 'restore' && input.content === null) return { content: null }
      if (input.expectedHash !== null || input.expectedMode !== undefined) throw fail()
      mkdirSync(cursor, { mode: 0o700 })
      stat = lstatSync(cursor)
    }
    if (!stat.isDirectory() || stat.isSymbolicLink() || realpathSync(cursor) !== cursor) throw fail()
    parents.push({ path: cursor, node: stat })
  }
  const checkParents = () => {
    if (parents.some(parent => !same(parent.node, lstatSync(parent.path)) || realpathSync(parent.path) !== parent.path)) throw fail()
  }
  checkParents()
  const before = (() => { try { return lstatSync(full) } catch (error) { missing(error as NodeJS.ErrnoException); return undefined } })()
  if (before && (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || before.size > 1_000_000)) throw fail()
  if (!before && input.action === 'read') return { content: null }
  if (!before) {
    if (input.action === 'delete') throw fail()
    if (input.action === 'restore' && input.content === null) return { content: null }
    if (input.expectedHash !== null || input.expectedMode !== undefined) throw fail()
  }
  let fd: number | undefined
  try {
    fd = openSync(full, (input.action === 'read' || input.action === 'delete' ? constants.O_RDONLY : constants.O_RDWR)
      | constants.O_NOFOLLOW | constants.O_NONBLOCK | (before ? 0 : constants.O_CREAT | constants.O_EXCL), 0o600)
    const opened = fstatSync(fd)
    if (!opened.isFile() || opened.nlink !== 1 || opened.size > 1_000_000 || before && !same(before, opened)) throw fail()
    const bytes = readBytes(fd, opened.size)
    const current = bytes.toString('utf8')
    const latest = fstatSync(fd)
    checkParents()
    if (!same(opened, lstatSync(full)) || latest.nlink !== 1 || latest.size !== opened.size
      || latest.mtimeMs !== opened.mtimeMs || latest.ctimeMs !== opened.ctimeMs) throw fail()
    if (input.action === 'read') return { content: current, mode: opened.mode & 0o777 }
    if (input.action === 'restore' && typeof input.content === 'string' && digest(bytes) === digest(input.content)
      && (input.restoreMode === undefined || input.restoreMode === (opened.mode & 0o777))) return { content: current, mode: opened.mode & 0o777 }
    if ((before ? digest(bytes) : null) !== input.expectedHash) throw fail()
    if (input.expectedMode !== undefined && input.expectedMode !== (opened.mode & 0o777)) throw fail()
    if (input.content === null || input.action === 'delete') {
      unlinkSync(full)
      checkParents()
      try { lstatSync(full); throw fail() }
      catch (error) { missing(error as NodeJS.ErrnoException) }
      return { content: null }
    }
    if (typeof input.content !== 'string') throw fail()
    ftruncateSync(fd, 0)
    const content = Buffer.from(input.content)
    for (let offset = 0; offset < content.length;) {
      const count = writeSync(fd, content, offset, content.length - offset, offset)
      if (!count) throw fail()
      offset += count
    }
    if (input.restoreMode !== undefined) fchmodSync(fd, input.restoreMode)
    fsyncSync(fd)
    checkParents()
    const finished = fstatSync(fd)
    if (!same(finished, lstatSync(full)) || finished.nlink !== 1 || digest(readBytes(fd, finished.size)) !== digest(input.content)) throw fail()
    return { content: input.content, mode: finished.mode & 0o777 }
  } finally { if (fd !== undefined) closeSync(fd) }
}

try {
  const raw = readFileSync(0, 'utf8')
  if (Buffer.byteLength(raw) > 8_000_000) throw fail()
  const result = operate(JSON.parse(raw) as ScopedFileRequest)
  process.stdout.write(JSON.stringify(result))
} catch (error) {
  process.stdout.write(JSON.stringify({ error: error instanceof Error ? error.message : '范围文件操作失败' }))
  process.exitCode = 1
}
