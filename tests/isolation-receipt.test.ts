import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import { RecoveryJournal } from '../src/recovery.ts'
import { runIsolated, type SingleProcessIdentity } from '../src/isolation.ts'
import * as isolation from '../src/isolation.ts'

function fixture() {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'npc-process-receipt-')))
  const cwd = join(directory, 'verification'), scratch = join(directory, 'scratch')
  mkdirSync(cwd); mkdirSync(scratch)
  return { directory, cwd, scratch, journal: new RecoveryJournal(directory),
    close: () => rmSync(directory, { recursive: true, force: true }) }
}

test('单进程真实关闭先落回执，再返回；新进程按 task/execution/epoch/PID 消费', { skip: process.platform !== 'darwin' }, async () => {
  const f = fixture()
  let identity!: SingleProcessIdentity
  try {
    assert.equal(typeof f.journal.singleProcesses, 'function', '需要单进程持久关闭接口')
    const journal = f.journal.singleProcesses()
    const result = await runIsolated({
      cwd: f.cwd, scratch: f.scratch, command: process.execPath, args: ['-e', "console.log('closed')"],
      signal: new AbortController().signal, execution: { taskId: 'task', executionId: 'execution' },
      terminationJournal: { ...journal, reserve(value) { identity = value; return journal.reserve(value) } },
    })
    assert.equal(result.exitCode, 0, result.output)
    const receipt = (await journal.read(identity))!
    assert.equal(receipt.kind, 'closed')
    assert.ok(receipt.pid! > 0)
    const output = execFileSync(process.execPath, ['--input-type=module', '-e', `
      import { RecoveryJournal } from './src/recovery.ts'
      import { recoverSingleProcess } from './src/isolation.ts'
      const result = await recoverSingleProcess(${JSON.stringify(identity)}, new RecoveryJournal(process.argv[1]).singleProcesses())
      console.log(JSON.stringify(result))
    `, f.directory], { cwd: new URL('..', import.meta.url), encoding: 'utf8' })
    assert.equal(JSON.parse(output).termination, 'confirmed')
    assert.equal((await isolation.recoverSingleProcess({ ...identity, epoch: randomUUID() }, journal)).termination, 'unknown')
  } finally { f.close() }
})

test('非 OCI 仅预留和 PID、进程已死亡均不能放行', async () => {
  const f = fixture()
  try {
    assert.equal(typeof isolation.recoverSingleProcess, 'function', '需要只读精确回执消费接口')
    const journal = f.journal.singleProcesses()
    const identity = { taskId: 'task', executionId: 'execution', epoch: randomUUID() }
    await journal.reserve(identity)
    await journal.started(identity, 2147483647)
    assert.equal((await isolation.recoverSingleProcess(identity, journal)).termination, 'unknown')
    assert.equal(await journal.read(identity), undefined)
  } finally { f.close() }
})

test('精确进程关闭但回执落盘失败保留 unsettled，不能只凭退出释放', { skip: process.platform !== 'darwin' }, async () => {
  const f = fixture()
  let identity!: SingleProcessIdentity
  try {
    assert.equal(typeof f.journal.singleProcesses, 'function', '需要单进程持久关闭接口')
    const journal = f.journal.singleProcesses()
    await assert.rejects(runIsolated({
      cwd: f.cwd, scratch: f.scratch, command: process.execPath, args: ['-e', 'process.exit(0)'],
      signal: new AbortController().signal, execution: { taskId: 'task', executionId: 'execution' },
      terminationJournal: { ...journal, reserve(value) { identity = value; return journal.reserve(value) },
        closed() { throw new Error('disk failed') } },
    }), (error: unknown) => {
      assert.equal((error as { unsettled?: boolean }).unsettled, true)
      return true
    })
    assert.equal((await isolation.recoverSingleProcess(identity, journal)).termination, 'unknown')
  } finally { f.close() }
})

test('单进程关闭已提交但投影报错，新 adapter 仍消费；回执内容损坏拒绝', { skip: process.platform !== 'darwin' }, async () => {
  const f = fixture()
  let identity!: SingleProcessIdentity
  try {
    const journal = f.journal.singleProcesses()
    await assert.rejects(runIsolated({
      cwd: f.cwd, scratch: f.scratch, command: process.execPath, args: ['-e', 'process.exit(0)'],
      signal: new AbortController().signal, execution: { taskId: 'task', executionId: 'execution' },
      terminationJournal: { ...journal, reserve(value) { identity = value; return journal.reserve(value) },
        async closed(receipt) { await journal.closed(receipt); throw new Error('projection failed') } },
    }), (error: unknown) => (error as { unsettled?: boolean }).unsettled === true)
    const fresh = new RecoveryJournal(f.directory).singleProcesses()
    assert.equal((await isolation.recoverSingleProcess(identity, fresh)).termination, 'confirmed')
    const db = new DatabaseSync(join(f.directory, 'recovery.sqlite'))
    try {
      const row = db.prepare('SELECT body FROM single_processes').get() as { body: string }
      const entry = JSON.parse(row.body)
      for (const receipt of [
        { ...entry.receipt, identity: { ...identity, executionId: 'other' } },
        { ...entry.receipt, pid: entry.pid + 1 }, { ...entry.receipt, backend: 'process-group' },
        { ...entry.receipt, signal: 'SIGKILL' }, { ...entry.receipt, termination: 'confirmed' },
      ]) {
        db.prepare('UPDATE single_processes SET body=?').run(JSON.stringify({ ...entry, receipt }))
        assert.equal((await isolation.recoverSingleProcess(identity, fresh)).termination, 'unknown')
      }
    } finally { db.close() }
  } finally { f.close() }
})
