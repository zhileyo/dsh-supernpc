import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../src/store.ts'
import { normalizeTokenUsage, tokenBudgetFailure } from '../src/token-budget.ts'

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'npc-tokens-'))
  const store = new Store(dir)
  const task = store.intake({ source: 'first', text: 'token budget', sessionId: 'source' })
  const identity = { taskId: task.id, attemptId: 'a1', childId: 'a1', executionRootId: 'execution-root' }
  return { dir, store, task, identity, close() { store.close(); rmSync(dir, { recursive: true }) } }
}
const provenance = 'admin:controlled-provider'

test('SDK disjoint cache fields and authoritative total are normalized without assuming absent caches zero', () => {
  assert.equal(normalizeTokenUsage({ inputTokens: 3, outputTokens: 2, cacheReadTokens: 4, cacheWriteTokens: 1 }).totalTokens, 10)
  assert.equal(normalizeTokenUsage({ inputTokens: 3, outputTokens: 2, totalTokens: 10 }).totalTokens, 10)
  for (const usage of [
    { inputTokens: 3, outputTokens: 2 },
    { inputTokens: 3, outputTokens: 2, cacheReadTokens: 0 },
    { inputTokens: 3, outputTokens: 2, totalTokens: 4 },
    { inputTokens: 3, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 9 },
    { inputTokens: 3, outputTokens: 2, totalTokens: NaN },
    { inputTokens: -1, outputTokens: 2, totalTokens: 9 },
    { inputTokens: 3, outputTokens: 2, reasoningTokens: 3, totalTokens: 9 },
    { inputTokens: Number.MAX_SAFE_INTEGER, outputTokens: 1, totalTokens: Number.MAX_SAFE_INTEGER },
  ]) assert.throws(() => normalizeTokenUsage(usage), /token/i)
})

test('atomic root reservation, unique ordinal/hash and idempotent settlement do not double charge', () => {
  const f = fixture()
  try {
    const a = f.store.tokens.reserve(f.identity, 'hash-a', 8, 10, provenance)
    assert.equal(a.ordinal, 1)
    assert.equal(f.store.tokens.snapshot(f.task.id).reserved, 8)
    assert.throws(() => f.store.tokens.reserve(f.identity, 'hash-b', 3, 10, provenance), error => {
      const failure = tokenBudgetFailure(error)
      assert.equal(failure?.code, 'budget-exhausted')
      assert.equal(failure?.tokenCode, 'token-budget-exhausted')
      return true
    })
    f.store.tokens.settle(a.id, { inputTokens: 2, outputTokens: 1, totalTokens: 3 }, provenance)
    f.store.tokens.settle(a.id, { inputTokens: 2, outputTokens: 1, totalTokens: 3 }, provenance)
    assert.equal(f.store.tokens.snapshot(f.task.id).used, 3)
    assert.throws(() => f.store.tokens.settle(a.id, { inputTokens: 3, outputTokens: 1, totalTokens: 4 }, provenance), /结算/)
    const b = f.store.tokens.reserve(f.identity, 'hash-a', 7, 10, provenance)
    assert.equal(b.ordinal, 2, 'same request content on retry is a new billable request')
    assert.notEqual(a.id, b.id)
    assert.equal(f.store.tokens.requests(f.task.id)[1]!.requestHash, 'hash-a')
  } finally { f.close() }
})

test('reserved/unknown survives restart and related intake, ceilings cannot be washed or increased', () => {
  const f = fixture()
  try {
    const reservation = f.store.tokens.reserve(f.identity, 'hash', 7, 10, provenance)
    f.store.tokens.unknown(reservation.id, 'transport failed')
    f.store.close()
    const resumed = new Store(f.dir)
    try {
      const cancelled = resumed.save({ ...resumed.get(f.task.id), status: 'cancelled' }, 'cancel')
      const related = resumed.intake({ source: 'again', text: cancelled.text, sessionId: 'source', relatedTaskId: cancelled.id })
      assert.equal(resumed.tokens.snapshot(related.id).reserved, 7)
      assert.equal(resumed.tokens.snapshot(related.id).unknown, 1)
      assert.throws(() => resumed.tokens.assertReady(related.id, 10), /未知/)
      assert.throws(() => resumed.tokens.reserve({ ...f.identity, taskId: related.id }, 'new', 1, 100, provenance), /预算|未知/)
      assert.throws(() => resumed.tokens.settle(reservation.id, { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, provenance), /未知/)
      assert.throws(() => resumed.save({ ...related, lineage: { ...related.lineage!, rootId: related.id } }, 'wash'), /lineage|关联/)
    } finally { resumed.close() }
  } finally { f.close() }
})

test('over-bound or illegal usage marks unknown without releasing reservation', () => {
  const f = fixture()
  try {
    const a = f.store.tokens.reserve(f.identity, 'hash', 5, 10, provenance)
    assert.throws(() => f.store.tokens.settle(a.id, { inputTokens: 4, outputTokens: 2, totalTokens: 6 }, provenance), /上界/)
    assert.equal(f.store.tokens.snapshot(f.task.id).reserved, 5)
    assert.equal(f.store.tokens.snapshot(f.task.id).unknown, 1)
  } finally { f.close() }
})
