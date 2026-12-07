import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Store } from '../src/store.ts'
import { KnowledgeRepository, knowledgeFingerprint } from '../src/knowledge.ts'
import { savedKnowledgeReview } from '../src/knowledge-review.ts'
import { Pipeline } from '../src/pipeline.ts'

for (const modern of [false, true]) test(`经验专审${modern ? '新草案' : '原合同'}持久精确身份，不能借普通审方结果入库`, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'onenpc-specialist-')), store = new Store(dir)
  const repository = new KnowledgeRepository(dir, { resolveSpecialistReview: savedKnowledgeReview(store), authorizeUser: () => true })
  try {
    const initial = store.intake({ source: '1', sessionId: 'source', text: '修复并发' })
    const reason = '旧快照覆盖新版'
    const task = store.save({ ...initial, status: 'stopped', negative: [{ at: new Date().toISOString(), round: 1, reason }] }, 'stopped')
    const source = { taskId: task.id, round: 1, negativeFingerprint: knowledgeFingerprint(reason) }
    repository.recordNegative({ ...source, scope: 'scope', defectFingerprint: 'defect', body: reason })
    const candidate = repository.propose({ source, submittedBy: 'source:source', scenario: '并发快照', failure: reason,
      cause: '版本未核对', solution: '使用CAS', conditions: '并发写入台账', keywords: ['并发'] })
    const pipeline = new Pipeline(store, { ...(modern ? { outputContract: 'draft-v1' as const } : {}), async run(input) {
      assert.equal(input.role, 'knowledge')
      assert.deepEqual(input.scope, [])
      input.onAccepted({ childId: input.attemptId, messageId: 'message', rootId: 'root' })
      input.onTerminated?.()
      return { childId: input.attemptId, messageId: 'message', rootId: 'root', output: '专审原文', stopReason: 'completed',
        structured: modern ? { verdict: 'pass', reason: '因果与范围有据', evidence: [1, 2] } :
          { candidateId: candidate.id, bodyHash: candidate.bodyHash, verdict: 'pass', reason: '因果与范围有据',
          evidence: ['旧快照覆盖新版', '版本未核对', '使用CAS'] } }
    } }, { allowedChecks: [], knowledge: repository })
    const reviewed = await pipeline.reviewKnowledge(candidate.id)
    assert.equal(reviewed.status, 'reviewed')
    assert.equal(reviewed.review?.specialist.role, 'knowledge')
    assert.equal(store.get(task.id).status, 'stopped')
    assert.equal(store.get(task.id).activeAttempt, undefined)
    assert.equal(repository.approve(candidate.id, { userId: 'user', authorizationId: 'auth', reason: '明确批准' }).status, 'approved')
    const attempt = store.get(task.id).attempts.at(-1)!
    if (modern) {
      assert.equal((attempt.modelOutput as any).candidateId, undefined)
      assert.equal((attempt.structured as any).candidateId, candidate.id)
      assert.equal((attempt.structured as any).bodyHash, candidate.bodyHash)
    }
    store.save({ ...store.get(task.id), attempts: [{ ...attempt, role: 'review' }] }, 'test-tamper')
    assert.equal(savedKnowledgeReview(store)({ candidateId: candidate.id, bodyHash: candidate.bodyHash, attemptId: attempt.id }, repository.reviewSubject(candidate.id)), undefined)
  } finally { repository.close(); store.close(); rmSync(dir, { recursive: true }) }
})
