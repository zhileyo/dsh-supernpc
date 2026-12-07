import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { closeSync, lstatSync, mkdirSync, mkdtempSync, openSync, realpathSync, linkSync, rmdirSync, unlinkSync, chmodSync } from 'node:fs'
import type { Stats } from 'node:fs'
import { createConnection, createServer } from 'node:net'
import type { Server, Socket } from 'node:net'
import { dirname, isAbsolute, join, resolve } from 'node:path'

export interface ExecutionIdentity {
  taskId: string
  attemptId: string
  rootId: string
  childId: string
  messageId: string
  epoch: string
}

/** Capability material: persist only in the owner's protected execution journal. */
export interface ExecutionEndpoint {
  socket: string
  secret: string
}

type Cancellation = { termination: 'confirmed' | 'unknown', detail: string }
type Entry = {
  identity: ExecutionIdentity
  dispose: () => Promise<void>
  onDisposed?: () => void | Promise<void>
  admission: boolean
  disposed: boolean
  cancellation?: Promise<Cancellation>
}

const limit = 16_384
const timeoutMs = 10_000
const fields = ['taskId', 'attemptId', 'rootId', 'childId', 'messageId', 'epoch'] as const
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const token = /^[a-zA-Z0-9_-]{32,128}$/
const hex = /^[a-f0-9]{64}$/
const unknown = (detail: string): Cancellation => ({ termination: 'unknown', detail })

export function identitySnapshot(value: unknown): ExecutionIdentity | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return
  const object = value as Record<string, unknown>
  if (Object.keys(object).length !== fields.length) return
  if (!fields.every(field => typeof object[field] === 'string' && object[field].length > 0 && object[field].length <= 4096)) return
  if (!uuid.test(object.epoch as string) && !token.test(object.epoch as string)) return
  return Object.fromEntries(fields.map(field => [field, object[field]])) as unknown as ExecutionIdentity
}

export function exactExecutionIdentity(left: ExecutionIdentity, right: ExecutionIdentity): boolean {
  return fields.every(field => left[field] === right[field])
}

function mac(secret: string, direction: string, nonce: string, identity: ExecutionIdentity, result?: Cancellation): string {
  return createHmac('sha256', secret).update(JSON.stringify([
    direction, nonce, ...fields.map(field => identity[field]), result?.termination, result?.detail
  ])).digest('hex')
}

function equalMac(left: unknown, right: string): boolean {
  return typeof left === 'string' && hex.test(left) && timingSafeEqual(Buffer.from(left, 'hex'), Buffer.from(right, 'hex'))
}

function canonicalDirectory(directory: string): string {
  if (typeof directory !== 'string' || !directory || directory.includes('\0')) throw new Error('Invalid control directory')
  let path = resolve(directory)
  // macOS system aliases are root-owned; all remaining ancestors must be link-free.
  if (process.platform === 'darwin') {
    for (const alias of ['/tmp', '/var']) {
      if (path !== alias && !path.startsWith(`${alias}/`)) continue
      if (lstatSync(alias).uid !== 0 || realpathSync(alias) !== `/private${alias}`) throw new Error('Unsafe system alias')
      path = `/private${path}`
      break
    }
  }
  return path
}

function checkAncestors(path: string): void {
  // Snapshot checks are not atomic protection against same-UID ancestor replacement.
  const uid = process.getuid?.()
  if (uid === undefined) throw new Error('Unix ownership required')
  let current = path
  for (;;) {
    const stat = lstatSync(current)
    if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.uid !== uid && stat.uid !== 0)) throw new Error('Unsafe control ancestor')
    if ((stat.mode & 0o022) !== 0 && !(stat.uid === 0 && (stat.mode & 0o1000) !== 0)) throw new Error('Writable control ancestor')
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
}

function checkDirectory(path: string): void {
  checkAncestors(path)
  const stat = lstatSync(path)
  if (stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o700) throw new Error('Control directory must be owned and 0700')
}

function socketPath(path: unknown): path is string {
  return typeof path === 'string' && isAbsolute(path) && !path.includes('\0')
    && resolve(path) === path && Buffer.byteLength(path) <= 103
}

function checkSocket(path: string): void {
  checkDirectory(dirname(path))
  const stat = lstatSync(path)
  if (!stat.isSocket() || stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o600) throw new Error('Unsafe control socket')
}

function sameFile(path: string, owned: Stats): boolean {
  try {
    checkDirectory(dirname(path))
    const stat = lstatSync(path)
    return stat.dev === owned.dev && stat.ino === owned.ino && stat.uid === owned.uid
      && stat.isSocket() === owned.isSocket() && stat.isFile() === owned.isFile()
  } catch { return false }
}

function unlinkOwned(path: string, owned: Stats): void {
  if (sameFile(path, owned)) unlinkSync(path)
}

/** One authenticated cancellation per connection; no SDK reconstruction or session actions. */
export class ExecutionControl {
  private directory: string
  private endpoint?: ExecutionEndpoint
  private server?: Server
  private starting?: Promise<ExecutionEndpoint>
  private closing?: Promise<void>
  private closed = false
  private ready = false
  private entries = new Map<string, Entry>()
  private epochs = new Map<string, Set<string>>()
  private sockets = new Set<Socket>()
  private socketFile?: { path: string, stat: Stats }
  private bindGuard?: { path: string, stat: Stats }
  private temporaryDirectory?: { path: string, stat: Stats }

  constructor(directory: string) {
    this.directory = directory
  }

  start(): Promise<ExecutionEndpoint> {
    if (this.closed) return Promise.reject(new Error('Execution control closed'))
    if (!this.starting) this.starting = this.listen()
    return this.starting.then(endpoint => ({ ...endpoint }))
  }

  private async listen(): Promise<ExecutionEndpoint> {
    let directory = canonicalDirectory(this.directory)
    checkAncestors(dirname(directory))
    try { mkdirSync(directory, { mode: 0o700 }) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw new Error('Cannot create control directory')
    }
    checkDirectory(directory)
    if (!socketPath(join(directory, 'b123456/s')) || !socketPath(join(directory, 's123456789012'))) {
      const temporaryRoot = canonicalDirectory('/tmp')
      checkAncestors(temporaryRoot)
      directory = mkdtempSync(join(temporaryRoot, 'ec-'))
      checkDirectory(directory)
      this.temporaryDirectory = { path: directory, stat: lstatSync(directory) }
    }
    this.directory = directory
    const staging = mkdtempSync(join(directory, 'b'))
    const bound = join(staging, 's')
    const address = join(directory, `s${randomBytes(6).toString('hex')}`)
    const endpoint = { socket: address, secret: randomBytes(32).toString('hex') }
    const server = createServer(socket => this.accept(socket))
    this.server = server
    server.on('error', () => {
      this.ready = false
      for (const socket of this.sockets) socket.destroy()
    })
    try {
      await new Promise<void>((resolve, reject) => {
        const fail = () => reject(new Error('Control socket listen failed'))
        server.once('error', fail)
        server.listen(bound, () => { server.off('error', fail); resolve() })
      })
      server.unref()
      chmodSync(bound, 0o600)
      // libuv unlinks its original bind path on close, even if another socket replaced it.
      // Publish without overwriting, then block the original path's parent with an owned file.
      // This makes libuv's unlink hit ENOTDIR; public cleanup uses our inode check only.
      linkSync(bound, address)
      this.socketFile = { path: address, stat: lstatSync(address) }
      unlinkSync(bound)
      rmdirSync(staging)
      const fd = openSync(staging, 'wx', 0o600)
      closeSync(fd)
      this.bindGuard = { path: staging, stat: lstatSync(staging) }
      checkSocket(address)
      this.endpoint = endpoint
      this.ready = !this.closed
      return endpoint
    } catch {
      await new Promise<void>(resolve => server.close(() => resolve()))
      if (this.socketFile) unlinkOwned(this.socketFile.path, this.socketFile.stat)
      if (this.bindGuard) unlinkOwned(this.bindGuard.path, this.bindGuard.stat)
      try { rmdirSync(staging) } catch {}
      this.removeTemporaryDirectory()
      throw new Error('Execution control start failed')
    }
  }

  register(identity: ExecutionIdentity, dispose: () => Promise<void>, onDisposed?: () => void | Promise<void>): () => void {
    const snapshot = identitySnapshot(identity)
    if (this.closed || !snapshot || typeof dispose !== 'function' || (onDisposed !== undefined && typeof onDisposed !== 'function')) {
      throw new Error('Invalid execution registration')
    }
    if (this.entries.has(snapshot.childId) || this.epochs.get(snapshot.childId)?.has(snapshot.epoch)) {
      throw new Error('Execution identity conflict or closed admission')
    }
    const entry: Entry = { identity: snapshot, dispose, onDisposed, admission: true, disposed: false }
    this.entries.set(snapshot.childId, entry)
    const epochs = this.epochs.get(snapshot.childId) ?? new Set<string>()
    epochs.add(snapshot.epoch)
    this.epochs.set(snapshot.childId, epochs)
    return () => {
      entry.admission = false
      if (this.entries.get(snapshot.childId) === entry) this.entries.delete(snapshot.childId)
    }
  }

  requestCancellation(endpoint: ExecutionEndpoint, identity: ExecutionIdentity, signal: AbortSignal): Promise<Cancellation> {
    return requestCancellation(endpoint, identity, signal)
  }

  private cancel(identity: ExecutionIdentity): Promise<Cancellation> {
    const entry = this.entries.get(identity.childId)
    if (!entry || !exactExecutionIdentity(entry.identity, identity)) return Promise.resolve(unknown('Execution identity unavailable'))
    if (entry.cancellation) return entry.cancellation
    if ((!entry.admission && !entry.disposed) || this.closed) return Promise.resolve(unknown('Execution admission closed'))
    // No await between full identity matching, admission closure and binding to this object.
    entry.admission = false
    entry.cancellation = Promise.resolve().then(async () => {
      try {
        if (!entry.disposed) {
          await entry.dispose()
          entry.disposed = true
        }
      }
      catch { return unknown('Execution dispose failed') }
      try { await entry.onDisposed?.() }
      catch {
        // The exact object was disposed. Retry only its idempotent durable callback, never dispose again.
        entry.cancellation = undefined
        return unknown('Execution disposal journal failed')
      }
      return { termination: 'confirmed', detail: 'Exact execution disposed and callback completed' } as Cancellation
    })
    return entry.cancellation
  }

  private accept(socket: Socket): void {
    socket.unref()
    this.sockets.add(socket)
    socket.on('error', () => {})
    const timer = setTimeout(() => socket.destroy(), timeoutMs)
    timer.unref()
    let buffer = Buffer.alloc(0)
    let admitted = false
    socket.on('close', () => { clearTimeout(timer); this.sockets.delete(socket) })
    socket.on('end', () => { if (!admitted) socket.destroy() })
    socket.on('data', chunk => {
      if (admitted) { socket.destroy(); return }
      if (!this.ready || !this.endpoint || buffer.length + chunk.length > limit) { socket.destroy(); return }
      buffer = Buffer.concat([buffer, chunk])
      const newline = buffer.indexOf(10)
      if (newline < 0) return
      if (newline !== buffer.length - 1) { socket.destroy(); return }
      admitted = true
      const endpoint = this.endpoint
      let identity: ExecutionIdentity | undefined
      let nonce: string
      try {
        const request = JSON.parse(buffer.subarray(0, newline).toString('utf8'))
        identity = identitySnapshot(request.identity)
        nonce = request.nonce
        // The secret never travels on the wire; a replacement socket cannot learn it.
        if (!identity || typeof nonce !== 'string' || !uuid.test(nonce)
          || !equalMac(request.mac, mac(endpoint.secret, 'cancel', nonce, identity))) {
          socket.destroy()
          return
        }
      } catch { socket.destroy(); return }
      const boundIdentity = identity
      void this.cancel(boundIdentity).then(result => {
        if (socket.destroyed) return
        const output = Buffer.from(`${JSON.stringify({
          ...result, nonce, mac: mac(endpoint.secret, 'receipt', nonce, boundIdentity, result)
        })}\n`)
        if (output.length > limit) { socket.destroy(); return }
        socket.end(output)
      })
    })
  }

  close(): Promise<void> {
    if (this.closing) return this.closing
    this.closed = true
    this.ready = false
    this.closing = (async () => {
      await this.starting?.catch(() => {})
      for (const socket of this.sockets) socket.destroy()
      if (this.server) await new Promise<void>(resolve => this.server!.close(() => resolve()))
      if (this.socketFile) unlinkOwned(this.socketFile.path, this.socketFile.stat)
      if (this.bindGuard) unlinkOwned(this.bindGuard.path, this.bindGuard.stat)
      this.removeTemporaryDirectory()
      this.entries.clear()
      this.epochs.clear()
      this.endpoint = undefined
    })()
    return this.closing
  }

  private removeTemporaryDirectory(): void {
    const owned = this.temporaryDirectory
    if (!owned) return
    try {
      checkAncestors(dirname(owned.path))
      const stat = lstatSync(owned.path)
      if (stat.isDirectory() && stat.dev === owned.stat.dev && stat.ino === owned.stat.ino && stat.uid === owned.stat.uid) rmdirSync(owned.path)
    } catch {}
  }
}

/** An aborted/timed-out RPC is unknown, not a rollback of owner-side disposal. */
export async function requestCancellation(endpoint: ExecutionEndpoint, identity: ExecutionIdentity, signal: AbortSignal): Promise<Cancellation> {
  let path: string
  let secret: string
  let snapshot: ExecutionIdentity
  let request: Buffer
  const nonce = randomUUID()
  try {
    const candidate = identitySnapshot(identity)
    path = endpoint.socket
    secret = endpoint.secret
    if (!candidate || !socketPath(path) || typeof secret !== 'string' || !hex.test(secret)) return unknown('Invalid cancellation capability')
    if (signal.aborted) return unknown('Cancellation request aborted')
    snapshot = candidate
    request = Buffer.from(`${JSON.stringify({ identity: snapshot, nonce, mac: mac(secret, 'cancel', nonce, snapshot) })}\n`)
    if (request.length > limit) return unknown('Cancellation request exceeds limit')
    checkSocket(path)
  } catch { return unknown('Cancellation endpoint unavailable') }
  return new Promise<Cancellation>(resolve => {
    const socket = createConnection({ path })
    let settled = false
    let buffer = Buffer.alloc(0)
    const finish = (result: Cancellation) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
      socket.destroy()
      resolve(result)
    }
    const abort = () => finish(unknown('Cancellation request aborted'))
    const timer = setTimeout(() => finish(unknown('Cancellation request timed out')), timeoutMs)
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) { abort(); return }
    socket.on('error', () => finish(unknown('Cancellation connection failed')))
    socket.on('close', () => finish(unknown('Cancellation receipt unavailable')))
    socket.on('connect', () => {
      if (signal.aborted) { abort(); return }
      try { checkSocket(path) }
      catch { finish(unknown('Cancellation endpoint changed')); return }
      socket.write(request)
    })
    socket.on('data', chunk => {
      if (buffer.length + chunk.length > limit) { finish(unknown('Cancellation receipt exceeds limit')); return }
      buffer = Buffer.concat([buffer, chunk])
      const newline = buffer.indexOf(10)
      if (newline < 0) return
      if (newline !== buffer.length - 1) { finish(unknown('Invalid cancellation receipt')); return }
      try {
        const result = JSON.parse(buffer.subarray(0, newline).toString('utf8'))
        if (result.nonce !== nonce || !['confirmed', 'unknown'].includes(result.termination) || typeof result.detail !== 'string'
          || !equalMac(result.mac, mac(secret, 'receipt', nonce, snapshot, result))) {
          finish(unknown('Invalid cancellation receipt'))
          return
        }
        // Only fixed diagnostics are returned, never peer-provided detail or SDK exceptions.
        finish(result.termination === 'confirmed'
          ? { termination: 'confirmed', detail: 'Exact execution disposed and callback completed' }
          : unknown('Owner could not confirm exact termination'))
      } catch { finish(unknown('Invalid cancellation receipt')) }
    })
  })
}
