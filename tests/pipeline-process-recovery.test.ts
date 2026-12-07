import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { Store } from '../src/store.ts'
import { Pipeline } from '../src/pipeline.ts'
import { RecoveryJournal } from '../src/recovery.ts'
import { runIsolated } from '../src/isolation.ts'
import type { SingleProcessIdentity } from '../src/isolation.ts'

test('正式单进程对账消费关闭回执，拒绝跨旨和旧epoch回执', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'npc-process-recovery-'))
  const store = new Store(join(directory, 'ledger'))
  try {
    const initial = store.intake({ source: 'process', sessionId: 's', text: '核验' })
    let identity: SingleProcessIdentity | undefined
    const journal = new RecoveryJournal(store.directory).singleProcesses()
    const scratch = join(directory, 'scratch')
    mkdirSync(scratch)
    const result = await runIsolated({
      command: process.execPath, args: ['-e', "console.log('actual')"],
      cwd: directory, scratch, signal: new AbortController().signal,
      execution: { taskId: initial.id, executionId: randomUUID() }, terminationJournal: {
        ...journal, reserve(value) { identity = value; return journal.reserve(value) },
      },
    })
    assert.ok(identity)
    assert.equal(result.output.trim(), 'actual')
    const pipeline = new Pipeline(store, { async run() { assert.fail('不能在对账时派发') } }, { allowedChecks: [] })
    let task = store.save({ ...initial, status: 'stopped', phase: 'verify',
      activeValidation: { cwd: directory, state: 'running', singleProcess: identity } }, 'crash-fixture')
    task = await pipeline.reconcile(task.id)
    assert.equal(task.activeValidation, undefined)
    assert.equal(task.status, 'stopped')
    assert.match(task.stopReason!, /原阶段复跑/)
    const stale = { ...identity, epoch: randomUUID() }
    task = store.save({ ...task, activeValidation: { cwd: directory, state: 'running', singleProcess: stale } }, 'stale-fixture')
    task = await pipeline.reconcile(task.id)
    assert.deepEqual(task.activeValidation?.singleProcess, stale)
    const sibling = store.intake({ source: 'sibling', sessionId: 's', text: '另一旨' })
    store.save({ ...sibling, status: 'stopped',
      activeValidation: { cwd: directory, state: 'running', singleProcess: identity } }, 'wrong-task')
    await assert.rejects(pipeline.reconcile(sibling.id), /身份.*旨意|旨意.*身份/)
    assert.deepEqual(store.get(sibling.id).activeValidation?.singleProcess, identity)
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }) }
})
