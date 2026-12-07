import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { Store } from '../src/store.ts'
import { RecoveryJournal } from '../src/recovery.ts'
import type { Attempt } from '../src/domain.ts'
import { randomUUID } from 'node:crypto'

test('精确 journal 即使已终止也拒绝携带额外身份字段的结果', () => {
  const directory = mkdtempSync(join(tmpdir(), 'npc-journal-boundary-'))
  const store = new Store(directory)
  try {
    const initial = store.intake({ source: 'test', text: 'answer', sessionId: 's' })
    const attempt: Attempt = { id: 'child', childId: 'child', messageId: 'message', role: 'answer',
      round: 1, input: 'answer', startAt: new Date().toISOString(), state: 'unknown' }
    const task = store.save({ ...initial, rootId: 'root', activeAttempt: attempt.id, attempts: [attempt] }, 'fixture')
    const journal = new RecoveryJournal(directory)
    const binding = journal.begin({ taskId: task.id, attemptId: attempt.id, role: attempt.role, prompt: attempt.input,
      signal: new AbortController().signal, scope: [], onStep() {}, onAccepted() {}, onOutput() {} }, 'root', attempt)
    journal.accepted(binding, 'child', 'message')
    journal.output(binding, { childId: 'child', messageId: 'message', rootId: 'root', output: 'saved', stopReason: 'completed' })
    journal.disposed(binding)
    const db = new DatabaseSync(join(directory, 'recovery.sqlite'))
    try {
      const row = db.prepare('SELECT body FROM executions').get() as { body: string }
      const original = JSON.parse(row.body)
      for (const field of ['id', 'role', 'attemptId', 'termination', 'consumed', 'beforeSnapshot']) {
        db.prepare('UPDATE executions SET body=?').run(JSON.stringify({
          ...original, result: { ...original.result, [field]: 'unexpected' },
        }))
        assert.throws(() => journal.read(task, attempt), /结果内容损坏/)
      }
    } finally { db.close() }
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }) }
})

test('dispose 持久事实绑定完整 epoch，缺失或篡改回执不能借 bare disposed 放行', () => {
  const directory = mkdtempSync(join(tmpdir(), 'npc-dispose-receipt-'))
  const store = new Store(directory)
  try {
    const initial = store.intake({ source: 'test', text: 'answer', sessionId: 's' })
    const attempt: Attempt = { id: 'child', childId: 'child', messageId: 'message', role: 'answer',
      round: 1, input: 'answer', startAt: new Date().toISOString(), state: 'unknown' }
    const task = store.save({ ...initial, rootId: 'root', activeAttempt: attempt.id, attempts: [attempt] }, 'fixture')
    const journal = new RecoveryJournal(directory)
    const binding = journal.begin({ taskId: task.id, attemptId: attempt.id, role: attempt.role, prompt: attempt.input,
      signal: new AbortController().signal, scope: [], onStep() {}, onAccepted() {}, onOutput() {} }, 'root', attempt)
    journal.accepted(binding, 'child', 'message')
    const identity = { taskId: task.id, attemptId: attempt.id, rootId: 'root', childId: 'child', messageId: 'message', epoch: randomUUID() }
    journal.control(binding, { socket: join(directory, 's'), secret: 'a'.repeat(64) }, identity)
    journal.disposed(binding)
    const db = new DatabaseSync(join(directory, 'recovery.sqlite'))
    try {
      const row = db.prepare('SELECT body FROM executions').get() as { body: string }
      const entry = JSON.parse(row.body)
      assert.deepEqual(entry.disposedIdentity, identity)
      assert.ok(journal.read(task, attempt)?.disposed)
      for (const patch of [{ disposedIdentity: undefined }, { disposedIdentity: { ...identity, epoch: randomUUID() } },
        { disposedIdentity: { ...identity, messageId: 'other' } }]) {
        db.prepare('UPDATE executions SET body=?').run(JSON.stringify({ ...entry, ...patch }))
        assert.throws(() => journal.read(task, attempt), /终止回执/)
      }
    } finally { db.close() }
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }) }
})
