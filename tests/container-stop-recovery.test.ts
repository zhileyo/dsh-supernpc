import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, mkdirSync, realpathSync, rmSync, lstatSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import { RecoveryJournal } from '../src/recovery.ts'
import { runContainer, recoverContainer, type ContainerExec, type ContainerReference } from '../src/container.ts'

const id = 'a'.repeat(64)
const runtime = { kind: 'docker' as const, executable: '/usr/bin/true', image: `test/validator@sha256:${'b'.repeat(64)}` }
const reference = { id, name: `onenpc-${'c'.repeat(32)}`, token: 'd'.repeat(64), taskId: 'task', executionId: 'execution' }
const ok = (stdout = '') => ({ exitCode: 0, stdout, stderr: '' })

function fixture() {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'npc-stop-recovery-')))
  const journal = new RecoveryJournal(directory)
  const cwd = join(directory, 'verification'), scratch = join(directory, 'scratch')
  mkdirSync(cwd); mkdirSync(scratch)
  return { directory, journal, cwd, scratch, close: () => rmSync(directory, { recursive: true, force: true }) }
}

function daemon(ref: ContainerReference = reference) {
  let removed = false, running = true
  let startedAt = '2026-11-23T00:00:00Z'
  const calls: string[] = []
  const exec: ContainerExec = async (_program, args) => {
    const command = args[0]!
    calls.push(command)
    if (command === 'container') return removed
      ? { exitCode: 1, stdout: '', stderr: `Error: No such container: ${args.at(-1)}` }
      : ok(JSON.stringify([{
        Id: id, Name: `/${ref.name}`,
        Config: { Labels: { 'dsh.onenpc.task': ref.taskId, 'dsh.onenpc.execution': ref.executionId, 'dsh.onenpc.token': ref.token } },
        State: { Status: running ? 'running' : 'exited', Running: running, ExitCode: running ? 0 : 137, Paused: false, Restarting: false,
          StartedAt: startedAt, FinishedAt: '2026-11-23T00:00:10Z' },
      }]))
    if (command === 'stop') { running = false; return ok(id) }
    if (command === 'rm') {
      assert.equal(running, false)
      assert.ok(!args.includes('--force'), '持久停止后不强删重新运行的对象')
      removed = true
      return ok(id)
    }
    throw new Error(`unexpected ${args.join(' ')}`)
  }
  return { calls, exec, remove: () => { removed = true }, restart: () => { running = true },
    rerun: () => { running = false; startedAt = '2026-11-23T00:00:05Z' } }
}

test('删除后投影崩溃：新进程消费固定 OCI 停止回执，不永久 unknown', async () => {
  const f = fixture(), d = daemon()
  try {
    assert.equal(typeof f.journal.containerStops, 'function', '需要独立持久停止接口')
    await assert.rejects(recoverContainer({
      runtime, reference, exec: d.exec, terminationJournal: f.journal.containerStops(),
      onFinish() { throw new Error('projection crash') },
    }), /projection crash/)
    assert.deepEqual(d.calls, ['container', 'stop', 'container', 'rm', 'container'])
    const output = execFileSync(process.execPath, ['--input-type=module', '-e', `
      import { RecoveryJournal } from './src/recovery.ts'
      import { recoverContainer } from './src/container.ts'
      const journal = new RecoveryJournal(process.argv[1])
      const result = await recoverContainer({
        runtime: ${JSON.stringify(runtime)}, reference: ${JSON.stringify(reference)},
        terminationJournal: journal.containerStops(),
        exec: async (_program, args) => ({exitCode:1,stdout:'',stderr:'Error: No such container: '+args.at(-1)})
      })
      console.log(JSON.stringify(result))
    `, f.directory], { cwd: new URL('..', import.meta.url), encoding: 'utf8' })
    assert.equal(JSON.parse(output).termination, 'confirmed')
    assert.equal(JSON.parse(output).exitCode, -1, '终止不等于验证通过')
  } finally { f.close() }
})

test('持久停止意图不是回执；回执写入失败时绝不 rm', async () => {
  const f = fixture(), d = daemon()
  try {
    const journal = f.journal.containerStops()
    const result = await recoverContainer({
      runtime, reference, exec: d.exec,
      terminationJournal: { ...journal, stopped() { throw new Error('disk failed') } },
    })
    assert.equal(result.termination, 'unknown')
    assert.ok(!d.calls.includes('rm'))
    d.remove()
    assert.equal((await recoverContainer({ runtime, reference, exec: d.exec, terminationJournal: journal })).termination, 'unknown')
  } finally { f.close() }
})

test('停止意图保存失败不得发送 stop/rm', async () => {
  const f = fixture(), d = daemon()
  try {
    const journal = f.journal.containerStops()
    const result = await recoverContainer({ runtime, reference, exec: d.exec,
      terminationJournal: { ...journal, stopping() { throw new Error('disk failed') } } })
    assert.equal(result.termination, 'unknown')
    assert.deepEqual(d.calls, ['container'])
  } finally { f.close() }
})

test('持久非 running 后 rm 失败：重启发现缺失可消费，重新 running 不得复用', async () => {
  const f = fixture(), d = daemon()
  try {
    const journal = f.journal.containerStops()
    const exec: ContainerExec = (program, args, options) => args[0] === 'rm'
      ? Promise.resolve({ exitCode: -1, stdout: '', stderr: 'lost rm', interrupted: 'timeout' })
      : d.exec(program, args, options)
    assert.equal((await recoverContainer({ runtime, reference, exec, terminationJournal: journal })).termination, 'unknown')
    d.restart()
    const calls = d.calls.length
    assert.equal((await recoverContainer({ runtime, reference, exec: d.exec, terminationJournal: journal })).termination, 'unknown')
    assert.deepEqual(d.calls.slice(calls), ['container'], '旧回执不得授权新的运行')
    d.remove()
    assert.equal((await recoverContainer({ runtime, reference, exec: d.exec, terminationJournal: journal })).termination, 'confirmed')
    for (const patch of [{ taskId: 'other' }, { executionId: 'other' }, { token: 'e'.repeat(64) }, { name: `onenpc-${'f'.repeat(32)}` }, { id: 'f'.repeat(64) }]) {
      assert.equal((await recoverContainer({ runtime, reference: { ...reference, ...patch }, exec: d.exec, terminationJournal: journal })).termination, 'unknown')
    }
    assert.equal((await recoverContainer({ runtime: { ...runtime, image: `test/other@sha256:${'b'.repeat(64)}` },
      reference, exec: d.exec, terminationJournal: journal })).termination, 'unknown')
  } finally { f.close() }
})

test('未取得 ID 的预留可以匹配同一停止回执，但不匹配其他 ID', async () => {
  const f = fixture(), d = daemon()
  try {
    const journal = f.journal.containerStops()
    await recoverContainer({ runtime, reference, exec: d.exec, terminationJournal: journal })
    const { id: _id, ...reserved } = reference
    assert.equal((await recoverContainer({ runtime, reference: reserved, exec: d.exec, terminationJournal: journal })).termination, 'confirmed')
    assert.equal((await recoverContainer({ runtime, reference: { ...reserved, id: 'f'.repeat(64) },
      exec: d.exec, terminationJournal: journal })).termination, 'unknown')
  } finally { f.close() }
})

test('同容器 ID 重新运行后又 exited，执行时间已变化不能复用旧停止回执', async () => {
  const f = fixture(), d = daemon()
  try {
    const journal = f.journal.containerStops()
    const exec: ContainerExec = (program, args, options) => args[0] === 'rm'
      ? Promise.resolve({ exitCode: -1, stdout: '', stderr: 'rm failed' }) : d.exec(program, args, options)
    assert.equal((await recoverContainer({ runtime, reference, exec, terminationJournal: journal })).termination, 'unknown')
    d.rerun()
    const calls = d.calls.length
    assert.equal((await recoverContainer({ runtime, reference, exec: d.exec, terminationJournal: journal })).termination, 'unknown')
    assert.deepEqual(d.calls.slice(calls), ['container'])
  } finally { f.close() }
})

test('runContainer 接受同一持久接口，create 前的取消不伪造停止回执', async () => {
  const f = fixture(), abort = new AbortController()
  try {
    const journal = f.journal.containerStops()
    let reserved!: ContainerReference
    const result = await runContainer({ runtime, cwd: f.cwd, scratch: f.scratch,
      command: ['/usr/bin/true'], taskId: 'task', executionId: 'execution', signal: abort.signal,
      terminationJournal: journal,
      onReserve(ref) { reserved = ref; abort.abort() },
      exec: async () => { throw new Error('must not create') },
    })
    assert.equal(result.termination, 'confirmed')
    assert.equal(await journal.read(runtime, reserved), undefined)
  } finally { f.close() }
})

test('停止回执已提交但回调报错：下一次仅清理；损坏回执不能靠缺失放行', async () => {
  const f = fixture(), d = daemon()
  try {
    const journal = f.journal.containerStops()
    const result = await recoverContainer({ runtime, reference, exec: d.exec,
      terminationJournal: { ...journal, async stopped(receipt) { await journal.stopped(receipt); throw new Error('after commit') } } })
    assert.equal(result.termination, 'unknown')
    assert.ok(!d.calls.includes('rm'))
    assert.equal((await recoverContainer({ runtime, reference, exec: d.exec, terminationJournal: journal })).termination, 'confirmed')
    assert.equal(lstatSync(join(f.directory, 'recovery.sqlite')).mode & 0o777, 0o600)
    const db = new DatabaseSync(join(f.directory, 'recovery.sqlite'))
    try {
      const row = db.prepare('SELECT body FROM container_stops').get() as { body: string }
      const entry = JSON.parse(row.body)
      for (const receipt of [
        { ...entry.receipt, reference: { ...entry.receipt.reference, id: 'f'.repeat(64) } },
        { ...entry.receipt, state: { ...entry.receipt.state, running: true } },
        { ...entry.receipt, state: { ...entry.receipt.state, finishedAt: '0001-01-01T00:00:00Z' } },
        { ...entry.receipt, termination: 'confirmed' },
      ]) {
        db.prepare('UPDATE container_stops SET body=?').run(JSON.stringify({ ...entry, receipt }))
        assert.equal((await recoverContainer({ runtime, reference, exec: d.exec, terminationJournal: journal })).termination, 'unknown')
      }
    } finally { db.close() }
  } finally { f.close() }
})
