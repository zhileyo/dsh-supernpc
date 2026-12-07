import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createHmac, randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createConnection, createServer } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { ExecutionControl, type ExecutionEndpoint, type ExecutionIdentity } from '../src/execution-control.ts'

function identity(): ExecutionIdentity {
  return { taskId: 'task', attemptId: 'attempt', rootId: 'parent', childId: 'child', messageId: 'message', epoch: randomUUID() }
}

async function fixture() {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'ec-'))
  const control = new ExecutionControl(directory)
  const endpoint = await control.start()
  return { directory, control, endpoint, async close() {
    await control.close()
    rmSync(directory, { recursive: true, force: true })
  } }
}

function raw(endpoint: ExecutionEndpoint, body: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(endpoint.socket)
    let output = ''
    socket.setTimeout(2000, () => socket.destroy(new Error('raw timeout')))
    socket.on('connect', () => socket.write(body))
    socket.on('data', chunk => { output += chunk.toString() })
    socket.on('error', reject)
    socket.on('close', () => resolve(output))
  })
}

function frame(endpoint: ExecutionEndpoint, id: ExecutionIdentity): string {
  const nonce = randomUUID()
  const values = ['taskId', 'attemptId', 'rootId', 'childId', 'messageId', 'epoch'] as const
  const mac = createHmac('sha256', endpoint.secret).update(JSON.stringify([
    'cancel', nonce, ...values.map(field => id[field]), undefined, undefined
  ])).digest('hex')
  return `${JSON.stringify({ identity: id, nonce, mac })}\n`
}

test('真实独立所有者与控制 Node 进程：只 dispose 精确对象一次并等 journal', async () => {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'ec-ipc-'))
  const moduleUrl = pathToFileURL(join(process.cwd(), 'src/execution-control.ts')).href
  const ownerScript = join(directory, 'owner.mjs')
  const callerScript = join(directory, 'caller.mjs')
  const id = identity()
  // 辅助脚本和受保护端点只写系统临时目录，不输出 secret。
  writeFileSync(ownerScript, `
    import { ExecutionControl } from ${JSON.stringify(moduleUrl)}
    import { writeFileSync, appendFileSync } from 'node:fs'
    const c = new ExecutionControl(${JSON.stringify(directory)})
    const e = await c.start()
    c.register(${JSON.stringify(id)}, async () => {
      appendFileSync(${JSON.stringify(join(directory, 'disposed'))}, 'exact\\n')
    }, async () => {
      await new Promise(r => setTimeout(r, 30))
      writeFileSync(${JSON.stringify(join(directory, 'journal'))}, 'disposed')
    })
    c.register({ ...${JSON.stringify(id)}, childId: 'sibling', epoch: crypto.randomUUID() },
      async () => { throw new Error('must not cancel sibling') })
    writeFileSync(${JSON.stringify(join(directory, 'endpoint.json'))}, JSON.stringify(e), { mode: 0o600 })
    console.log('ready')
    process.on('message', async () => { await c.close(); process.disconnect() })
  `, { mode: 0o600 })
  writeFileSync(callerScript, `
    import { ExecutionControl } from ${JSON.stringify(moduleUrl)}
    import { readFileSync } from 'node:fs'
    const c = new ExecutionControl(${JSON.stringify(directory)})
    const e = JSON.parse(readFileSync(${JSON.stringify(join(directory, 'endpoint.json'))}, 'utf8'))
    const results = await Promise.all(Array.from({length: 8}, () => c.requestCancellation(e,
      ${JSON.stringify(id)}, new AbortController().signal)))
    console.log(JSON.stringify({pid:process.pid, results}))
    await c.close()
  `, { mode: 0o600 })
  const owner = spawn(process.execPath, [ownerScript], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] })
  assert.ok(owner.stdout && owner.stderr)
  const ownerExit = once(owner, 'exit')
  let errors = ''
  owner.stderr.on('data', chunk => { errors += chunk.toString() })
  try {
    await Promise.race([
      once(owner.stdout, 'data'),
      ownerExit.then(() => { throw new Error(`owner exited: ${errors}`) }),
      delay(3000).then(() => { throw new Error('owner ready timeout') })
    ])
    const caller = spawn(process.execPath, [callerScript], { stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    caller.stdout.on('data', chunk => { output += chunk.toString() })
    caller.stderr.on('data', chunk => { errors += chunk.toString() })
    const [code] = await once(caller, 'exit')
    assert.equal(code, 0, errors)
    const result = JSON.parse(output)
    assert.notEqual(result.pid, owner.pid)
    assert.ok(result.results.every((r: { termination: string }) => r.termination === 'confirmed'))
    assert.equal(readFileSync(join(directory, 'disposed'), 'utf8'), 'exact\n')
    assert.equal(readFileSync(join(directory, 'journal'), 'utf8'), 'disposed')
    assert.equal(lstatSync(join(directory, 'endpoint.json')).mode & 0o777, 0o600)
  } finally {
    if (owner.connected) owner.send('close')
    await Promise.race([ownerExit, delay(3000).then(() => { owner.kill() })])
    rmSync(directory, { recursive: true, force: true })
  }
})

test('完整 identity 与 secret 原子匹配，错配和缺失不取消兄弟', async () => {
  const f = await fixture()
  const id = identity()
  let count = 0
  f.control.register(id, async () => { count += 1 })
  try {
    for (const field of ['taskId', 'attemptId', 'rootId', 'childId', 'messageId', 'epoch'] as const) {
      const result = await f.control.requestCancellation(f.endpoint, { ...id, [field]: 'wrong' }, new AbortController().signal)
      assert.equal(result.termination, 'unknown', field)
    }
    const bad = await f.control.requestCancellation({ ...f.endpoint, secret: '0'.repeat(64) }, id, new AbortController().signal)
    assert.equal(bad.termination, 'unknown')
    assert.ok(!bad.detail.includes(f.endpoint.secret))
    assert.equal(count, 0)
    assert.equal((await f.control.requestCancellation(f.endpoint, id, new AbortController().signal)).termination, 'confirmed')
    assert.equal(count, 1)
  } finally { await f.close() }
})

test('精确重复并发合并，回执丢失重连仍复用同一次 dispose/onDisposed', async () => {
  const f = await fixture()
  const id = identity()
  let count = 0
  let journals = 0
  let entered!: () => void
  const started = new Promise<void>(resolve => { entered = resolve })
  f.control.register(id, async () => { count += 1; entered(); await delay(40) }, async () => { journals += 1; await delay(20) })
  try {
    const lost = createConnection(f.endpoint.socket)
    lost.on('error', () => {})
    await once(lost, 'connect')
    lost.write(frame(f.endpoint, id))
    await started
    lost.destroy()
    const results = await Promise.all(Array.from({ length: 12 }, () =>
      f.control.requestCancellation(f.endpoint, id, new AbortController().signal)))
    assert.ok(results.every(r => r.termination === 'confirmed'))
    assert.equal(count, 1)
    assert.equal(journals, 1)
    assert.equal((await f.control.requestCancellation(f.endpoint, id, new AbortController().signal)).termination, 'confirmed')
  } finally { await f.close() }
})

test('dispose 已成功但持久回调失败：精确重连只重试回调，不再次 dispose', async () => {
  const f = await fixture(), id = identity()
  let disposals = 0, journals = 0
  f.control.register(id, async () => { disposals++ }, async () => {
    journals++
    if (journals === 1) throw new Error('transient journal failure')
  })
  try {
    assert.equal((await f.control.requestCancellation(f.endpoint, id, new AbortController().signal)).termination, 'unknown')
    const results = await Promise.all(Array.from({ length: 8 }, () =>
      f.control.requestCancellation(f.endpoint, id, new AbortController().signal)))
    assert.ok(results.every(result => result.termination === 'confirmed'))
    assert.equal(disposals, 1)
    assert.equal(journals, 2)
  } finally { await f.close() }
})

test('超时、abort、dispose/onDisposed 异常不能 confirmed，也不泄漏异常文本', async () => {
  const f = await fixture()
  try {
    for (const mode of ['dispose-fail', 'journal-fail', 'hang', 'journal-hang']) {
      const id = { ...identity(), childId: mode }
      let count = 0
      f.control.register(id, async () => {
        count += 1
        if (mode === 'dispose-fail') throw new Error(f.endpoint.secret)
        if (mode === 'hang') await new Promise(() => {})
      }, async () => {
        if (mode === 'journal-fail') throw new Error(f.endpoint.secret)
        if (mode === 'journal-hang') await new Promise(() => {})
      })
      const result = await f.control.requestCancellation(f.endpoint, id, AbortSignal.timeout(60))
      assert.equal(result.termination, 'unknown', mode)
      assert.ok(!result.detail.includes(f.endpoint.secret))
      const again = await f.control.requestCancellation(f.endpoint, id, AbortSignal.timeout(60))
      assert.equal(again.termination, 'unknown')
      assert.equal(count, 1)
    }
    const id = identity()
    let count = 0
    f.control.register(id, async () => { count += 1 })
    const abort = new AbortController()
    abort.abort(new Error(f.endpoint.secret))
    assert.equal((await f.control.requestCancellation(f.endpoint, id, abort.signal)).termination, 'unknown')
    assert.equal(count, 0)
    const pending = f.control.requestCancellation(f.endpoint, { ...id, childId: 'missing' }, AbortSignal.timeout(1))
    assert.equal((await pending).termination, 'unknown')
  } finally { await f.close() }
})

test('默认请求期限覆盖不提供 timeout 的调用方', { timeout: 15_000 }, async () => {
  const f = await fixture()
  const id = identity()
  f.control.register(id, async () => await new Promise(() => {}))
  try {
    assert.equal((await f.control.requestCancellation(f.endpoint, id, new AbortController().signal)).termination, 'unknown')
  } finally { await f.close() }
})

test('身份冲突拒绝，取消后 admission 关闭，注销和 child 替换不误关新 epoch', async () => {
  const f = await fixture()
  const id = identity()
  let old = 0
  let next = 0
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const unregister = f.control.register(id, async () => { old += 1; await gate })
  try {
    assert.throws(() => f.control.register(id, async () => {}))
    assert.throws(() => f.control.register({ ...id, epoch: randomUUID() }, async () => {}))
    const pending = f.control.requestCancellation(f.endpoint, id, new AbortController().signal)
    while (!old) await delay(1)
    assert.throws(() => f.control.register({ ...id, epoch: randomUUID() }, async () => {}))
    unregister()
    const replacement = { ...id, epoch: randomUUID() }
    f.control.register(replacement, async () => { next += 1 })
    unregister()
    release()
    assert.equal((await pending).termination, 'confirmed')
    assert.equal((await f.control.requestCancellation(f.endpoint, id, new AbortController().signal)).termination, 'unknown')
    assert.equal(next, 0)
    assert.equal((await f.control.requestCancellation(f.endpoint, replacement, new AbortController().signal)).termination, 'confirmed')
    assert.equal(old, 1)
    assert.equal(next, 1)
    assert.throws(() => f.control.register(replacement, async () => {}))
  } finally { await f.close() }
})

test('身份与端点快照不受调用方突变影响', async () => {
  const f = await fixture()
  const id = identity()
  const saved = { ...id }
  let count = 0
  f.control.register(id, async () => { count += 1 })
  id.epoch = randomUUID()
  try {
    assert.equal((await f.control.requestCancellation(f.endpoint, id, new AbortController().signal)).termination, 'unknown')
    const endpoint = { ...f.endpoint }
    const pending = f.control.requestCancellation(endpoint, saved, new AbortController().signal)
    saved.messageId = 'mutated'
    endpoint.secret = 'mutated'
    assert.equal((await pending).termination, 'confirmed')
    assert.equal(count, 1)
  } finally { await f.close() }
})

test('注销后不能将旧完整 identity 或同 child/epoch 绑定到新闭包', async () => {
  const f = await fixture()
  const id = identity()
  const unregister = f.control.register(id, async () => {})
  unregister()
  try {
    assert.throws(() => f.control.register(id, async () => {}))
    assert.throws(() => f.control.register({ ...id, messageId: 'new-message' }, async () => {}))
  } finally { await f.close() }
})

test('仅 Unix socket，输入输出 16k 上限，坏帧、重复帧和重连不触发错误取消', async () => {
  const f = await fixture()
  const id = identity()
  let count = 0
  f.control.register(id, async () => { count += 1 })
  try {
    for (const socket of ['http://localhost:80', 'localhost:80', '\\\\.\\pipe\\x', '\0abstract']) {
      assert.equal((await f.control.requestCancellation({ ...f.endpoint, socket }, id, new AbortController().signal)).termination, 'unknown')
    }
    assert.equal((await f.control.requestCancellation(f.endpoint, { ...id, taskId: 'x'.repeat(16_384) }, new AbortController().signal)).termination, 'unknown')
    assert.equal((await f.control.requestCancellation(f.endpoint, {
      ...id, taskId: 'a'.repeat(4096), attemptId: 'b'.repeat(4096), rootId: 'c'.repeat(4096), messageId: 'd'.repeat(4096)
    }, new AbortController().signal)).termination, 'unknown')
    for (const body of ['x'.repeat(16_385), '{bad}\n', '{}\n', `${frame(f.endpoint, id)}{}\n`]) {
      await raw(f.endpoint, body)
    }
    assert.equal(count, 0)
    const missing = { ...id } as Partial<ExecutionIdentity>
    delete missing.messageId
    await raw(f.endpoint, `${JSON.stringify({ secret: f.endpoint.secret, identity: missing })}\n`)
    assert.equal(count, 0)
    const fakePath = join(f.directory, 'fake.sock')
    const fake = createServer(socket => {
      socket.on('error', () => {})
      socket.on('data', () => socket.end('x'.repeat(16_385)))
    })
    fake.listen(fakePath)
    await once(fake, 'listening')
    chmodSync(fakePath, 0o600)
    try {
      assert.equal((await f.control.requestCancellation({ ...f.endpoint, socket: fakePath }, id, new AbortController().signal)).termination, 'unknown')
    } finally { await new Promise<void>(resolve => fake.close(() => resolve())) }
    assert.equal((await f.control.requestCancellation(f.endpoint, id, new AbortController().signal)).termination, 'confirmed')
  } finally { await f.close() }
})

test('专有目录和 socket 权限、幂等 start/close、close 不 dispose 对象', async () => {
  const f = await fixture()
  let count = 0
  f.control.register(identity(), async () => { count += 1 })
  try {
    assert.equal(lstatSync(f.directory).mode & 0o777, 0o700)
    assert.equal(lstatSync(f.endpoint.socket).mode & 0o777, 0o600)
    assert.ok(Buffer.byteLength(f.endpoint.socket) <= 103)
    assert.ok(/^[a-f0-9]{64}$/.test(f.endpoint.secret))
    assert.deepEqual(await Promise.all([f.control.start(), f.control.start()]), [f.endpoint, f.endpoint])
    const idle = createConnection(f.endpoint.socket)
    idle.on('error', () => {})
    await once(idle, 'connect')
    await f.control.close()
    assert.equal(count, 0)
    assert.equal(existsSync(f.endpoint.socket), false)
    assert.equal((await f.control.requestCancellation(f.endpoint, identity(), new AbortController().signal)).termination, 'unknown')
    assert.throws(() => f.control.register(identity(), async () => {}))
    await assert.rejects(f.control.start())
    await f.control.close()
  } finally { await f.close() }
})

test('拒绝链接祖先和不安全权限；深目录用独占随机 /tmp 地址，不覆盖已有 socket', async () => {
  const base = mkdtempSync(join(realpathSync(tmpdir()), 'ec-path-'))
  try {
    const insecure = join(base, 'insecure')
    mkdirSync(insecure, { mode: 0o755 })
    await assert.rejects(new ExecutionControl(insecure).start())
    assert.equal(lstatSync(insecure).mode & 0o777, 0o755)
    symlinkSync(base, join(base, 'linked'))
    await assert.rejects(new ExecutionControl(join(base, 'linked', 'owner')).start())
    const long = join(base, 'x'.repeat(100))
    mkdirSync(long, { mode: 0o700 })
    const control = new ExecutionControl(long)
    const endpoint = await control.start()
    try {
      assert.ok(endpoint.socket.startsWith(`${realpathSync('/tmp')}/`))
      assert.ok(Buffer.byteLength(endpoint.socket) <= 103)
      assert.equal(lstatSync(join(endpoint.socket, '..')).mode & 0o777, 0o700)
      const second = new ExecutionControl(long)
      try { assert.notEqual((await second.start()).socket, endpoint.socket) }
      finally { await second.close() }
    } finally { await control.close() }
    assert.equal(existsSync(join(endpoint.socket, '..')), false, '只清理自己建立的临时目录')
    const path = join(base, 'existing.sock')
    const existing = createServer()
    existing.listen(path)
    await once(existing, 'listening')
    try {
      await assert.rejects(new ExecutionControl(path).start())
      assert.ok(lstatSync(path).isSocket())
    } finally { await new Promise<void>(resolve => existing.close(() => resolve())) }
  } finally { rmSync(base, { recursive: true, force: true }) }
})

test('未 close 的 server 和闲置服务端 socket 不阻止进程退出', { timeout: 4000 }, async () => {
  const directory = mkdtempSync(join(realpathSync('/tmp'), 'ec-unref-'))
  const moduleUrl = pathToFileURL(join(process.cwd(), 'src/execution-control.ts')).href
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { ExecutionControl } from ${JSON.stringify(moduleUrl)}
    import { createConnection } from 'node:net'
    import { once } from 'node:events'
    const control = new ExecutionControl(${JSON.stringify(directory)})
    const endpoint = await control.start()
    const socket = createConnection(endpoint.socket)
    await once(socket, 'connect')
    socket.unref()
    console.log('ready')
  `], { stdio: ['ignore', 'pipe', 'pipe'] })
  let output = ''
  child.stdout.on('data', chunk => { output += chunk.toString() })
  const exit = once(child, 'exit')
  const timer = setTimeout(() => child.kill(), 2000)
  try {
    const [code] = await exit
    assert.equal(code, 0)
    assert.equal(output.trim(), 'ready')
  } finally {
    clearTimeout(timer)
    rmSync(directory, { recursive: true, force: true })
  }
})

test('close 不 unlink 同路径替代 socket', async () => {
  const f = await fixture()
  unlinkSync(f.endpoint.socket)
  const replacement = createServer()
  replacement.listen(f.endpoint.socket)
  await once(replacement, 'listening')
  const inode = lstatSync(f.endpoint.socket).ino
  try {
    await f.control.close()
    assert.ok(existsSync(f.endpoint.socket))
    assert.equal(lstatSync(f.endpoint.socket).ino, inode)
  } finally {
    await new Promise<void>(resolve => replacement.close(() => resolve()))
    await f.close()
  }
})

test('替代 socket 不获知 secret，伪造 confirmed 和重放旧 nonce 回执均 unknown', async () => {
  const f = await fixture()
  const id = identity()
  let disposed = 0
  f.control.register(id, async () => { disposed += 1 })
  const originalReceipt = await raw(f.endpoint, frame(f.endpoint, id))
  assert.equal(JSON.parse(originalReceipt).termination, 'confirmed')
  assert.equal(disposed, 1)
  unlinkSync(f.endpoint.socket)
  const requests: string[] = []
  let replay = false
  const fake = createServer(socket => {
    socket.on('error', () => {})
    socket.on('data', body => {
      const text = body.toString()
      requests.push(text)
      const request = JSON.parse(text)
      socket.end(replay ? originalReceipt : `${JSON.stringify({
        termination: 'confirmed', detail: f.endpoint.secret, nonce: request.nonce, mac: '0'.repeat(64)
      })}\n`)
    })
  })
  fake.listen(f.endpoint.socket)
  await once(fake, 'listening')
  chmodSync(f.endpoint.socket, 0o600)
  try {
    for (const mode of [false, true]) {
      replay = mode
      const result = await f.control.requestCancellation(f.endpoint, id, new AbortController().signal)
      assert.equal(result.termination, 'unknown')
      assert.ok(!result.detail.includes(f.endpoint.secret))
    }
    assert.ok(requests.every(request => !request.includes(f.endpoint.secret)))
    assert.notEqual(JSON.parse(requests[0]).nonce, JSON.parse(requests[1]).nonce)
    assert.equal(disposed, 1)
  } finally {
    await new Promise<void>(resolve => fake.close(() => resolve()))
    await f.close()
  }
})
