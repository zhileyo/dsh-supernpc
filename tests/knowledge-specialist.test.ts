import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { KnowledgeRepository, knowledgeFingerprint, type KnowledgeReviewSubject, type KnowledgeSpecialistResult,
  type KnowledgeReviewRequest, type KnowledgeOptions } from '../src/knowledge.ts'

const now = Date.parse('2026-11-23T00:00:00.000Z')
const source = { taskId: 'task', round: 1, negativeFingerprint: knowledgeFingerprint('负证据') }
const input = {
  source, submittedBy: 'worker', scenario: 'SQLite 版本', failure: '覆盖旧快照',
  cause: '缺少 CAS', solution: '原子版本条件', conditions: 'SQLite 版本更新', keywords: ['SQLite'],
}
const query = { taskId: 'next', round: 1, scope: 'repo', text: 'SQLite' }
const approval = { userId: 'user', authorizationId: 'click', reason: '核对正文批准' }

function result(request: KnowledgeReviewRequest, subject: KnowledgeReviewSubject): KnowledgeSpecialistResult {
  return {
    ...request, purpose: 'knowledge-candidate-review', role: 'knowledge',
    source: { ...subject.body.source }, scope: subject.body.scope, rootId: 'root',
    childId: `child:${request.attemptId}`, messageId: `message:${request.attemptId}`,
    independentOf: [subject.body.submittedBy, 'work-child'], reviewerId: `child:${request.attemptId}`,
    verdict: 'pass', reason: '核对候选完整正文', evidence: ['专项结果正文'],
    completedAt: new Date(now).toISOString(),
  }
}

function fixture(resolveSpecialistReview: KnowledgeOptions['resolveSpecialistReview']) {
  const directory = mkdtempSync(join(tmpdir(), 'knowledge-specialist-'))
  const options = { clock: () => now, authorizeUser: () => true, resolveSpecialistReview }
  const repo = new KnowledgeRepository(directory, options)
  repo.recordNegative({ ...source, scope: 'repo', defectFingerprint: 'cas', body: '负证据' })
  const card = repo.propose(input)
  const request = { candidateId: card.id, bodyHash: card.bodyHash, attemptId: 'attempt' }
  return { directory, repo, card, request, options,
    close() { repo.close(); rmSync(directory, { recursive: true, force: true }) } }
}

test('普通任务 review 与调用方 verdict 不能冒充候选专审', () => {
  const directory = mkdtempSync(join(tmpdir(), 'knowledge-specialist-'))
  const repo = new KnowledgeRepository(directory, { authorizeUser: () => true })
  try {
    repo.recordNegative({ ...source, scope: 'repo', defectFingerprint: 'cas', body: '负证据' })
    const card = repo.propose(input)
    assert.throws(() => repo.review(card.id, {
      reviewerId: 'task-review-child', verdict: 'pass', reason: '普通任务已评审', evidence: ['task-review'],
    }), /专审合同/)
    assert.equal(repo.get(card.id).status, 'pending')
    assert.throws(() => repo.approve(card.id, approval), /审查/)
  } finally { repo.close(); rmSync(directory, { recursive: true, force: true }) }
})

test('无可信专审结果解析器时拒绝伪造完整合同', () => {
  const directory = mkdtempSync(join(tmpdir(), 'knowledge-specialist-'))
  const repo = new KnowledgeRepository(directory)
  try {
    repo.recordNegative({ ...source, scope: 'repo', defectFingerprint: 'cas', body: '负证据' })
    const card = repo.propose(input)
    assert.equal(typeof card.bodyHash, 'string')
    assert.throws(() => repo.review(card.id, { candidateId: card.id, attemptId: 'attempt', bodyHash: card.bodyHash }), /可信.*专审/)
  } finally { repo.close(); rmSync(directory, { recursive: true, force: true }) }
})

test('可信专审绑定完整正文及独立节点，引用正文不可变且重开可回放', () => {
  const directory = mkdtempSync(join(tmpdir(), 'knowledge-specialist-'))
  const options = {
    clock: () => now,
    authorizeUser: () => true,
    resolveSpecialistReview: (request: { attemptId: string; bodyHash: string }, subject: KnowledgeReviewSubject) => ({
      purpose: 'knowledge-candidate-review' as const, candidateId: subject.candidateId,
      bodyHash: subject.bodyHash, source: subject.body.source, scope: subject.body.scope,
      attemptId: request.attemptId, role: 'knowledge' as const,
      rootId: 'root', childId: 'historian', messageId: 'message',
      independentOf: ['worker', 'work-child'], reviewerId: 'historian',
      verdict: 'pass' as const, reason: '独立核对候选正文', evidence: ['专项持久结果'],
      completedAt: new Date(now).toISOString(),
    }),
  }
  let repo = new KnowledgeRepository(directory, options)
  try {
    repo.recordNegative({ ...source, scope: 'repo', defectFingerprint: 'cas', body: '负证据' })
    const card = repo.propose(input)
    repo.review(card.id, { candidateId: card.id, attemptId: 'attempt', bodyHash: card.bodyHash })
    repo.approve(card.id, approval)
    const hit = repo.search(query).hits[0]!
    assert.equal(hit.citation.bodyHash, card.bodyHash)
    for (const field of ['failure', 'cause', 'solution', 'conditions'] as const) {
      assert.equal(hit.citation[field], input[field])
      assert.equal(Reflect.set(hit.citation, field, '篡改'), false)
    }
    assert.ok(Object.isFrozen(hit.citation))
    assert.ok(Object.isFrozen(hit.citation.source))
    assert.ok(Object.isFrozen(hit.citation.keywords))
    assert.ok(Object.isFrozen(hit.citation.review.evidence))
    hit.candidate.solution = '更改可写视图'
    assert.equal(hit.citation.solution, input.solution)
    repo.close()
    repo = new KnowledgeRepository(directory, { clock: () => now })
    assert.deepEqual(repo.retrievalLogs(query)[0]!.hits[0]!.citation, hit.citation)
    assert.ok(Object.isFrozen(repo.retrievalLogs(query)[0]!.hits[0]!.citation))
    assert.equal(repo.search(query).hits[0]!.citation.solution, input.solution)
  } finally { repo.close(); rmSync(directory, { recursive: true, force: true }) }
})

test('全文 hash 覆盖场景、失败、原因、解法、条件、关键词、时效、来源、作用域及缺陷', () => {
  const f = fixture(result)
  try {
    const subject = f.repo.reviewSubject(f.card.id)
    assert.equal(subject.bodyHash, createHash('sha256').update(JSON.stringify(subject.body)).digest('hex'))
    assert.equal(Reflect.set(subject.body, 'solution', '改写'), false)
    for (const change of [
      { scenario: '其他 SQLite 版本' }, { failure: '其他失败' }, { cause: '其他原因' },
      { solution: '其他方案' }, { conditions: 'SQLite 另一个条件' }, { keywords: ['SQLite', '版本'] },
      { expiresAt: '2027-01-01T00:00:00.000Z' }, { submittedBy: 'other-worker' },
    ]) assert.notEqual(f.repo.propose({ ...input, ...change }).bodyHash, f.card.bodyHash)
    f.repo.recordNegative({ ...source, taskId: 'other', scope: 'other', defectFingerprint: 'other', body: '负证据' })
    assert.notEqual(f.repo.propose({ ...input, source: { ...source, taskId: 'other' } }).bodyHash, f.card.bodyHash)
  } finally { f.close() }
})

test('请求绑定错误和夹带 verdict 在解析器前被拒绝', () => {
  let calls = 0
  const f = fixture((request, subject) => { calls++; return result(request, subject) })
  try {
    assert.throws(() => f.repo.review(f.card.id, { ...f.request, candidateId: 'wrong' }), /候选|哈希/)
    assert.throws(() => f.repo.review(f.card.id, { ...f.request, bodyHash: 'a'.repeat(64) }), /哈希/)
    assert.throws(() => f.repo.review(f.card.id, { ...f.request, verdict: 'pass' } as KnowledgeReviewRequest), /专审合同/)
    assert.equal(calls, 0)
    assert.equal(f.repo.get(f.card.id).status, 'pending')
  } finally { f.close() }
})

test('解析结果须匹配 candidate/hash/attempt/来源/作用域且为 knowledge 独立节点', () => {
  const changes: Record<string, unknown>[] = [
    { candidateId: 'wrong' }, { bodyHash: 'a'.repeat(64) }, { attemptId: 'wrong' },
    { purpose: 'task-review' }, { role: 'review' }, { scope: 'other' },
    { source: { ...source, taskId: 'other' } }, { source: { ...source, round: 2 } },
    { source: { ...source, negativeFingerprint: 'b'.repeat(64) } },
    { childId: 'root', reviewerId: 'root' }, { childId: 'worker', reviewerId: 'worker' },
    { childId: 'work-child', reviewerId: 'work-child' }, { reviewerId: 'pretend-reviewer' },
    { independentOf: ['other'] }, { evidence: [] }, { completedAt: '2027-01-01T00:00:00.000Z' },
  ]
  for (const change of changes) {
    const f = fixture((request, subject) => ({ ...result(request, subject), ...change }) as KnowledgeSpecialistResult)
    try {
      assert.throws(() => f.repo.review(f.card.id, f.request), Error, JSON.stringify(change))
      assert.equal(f.repo.get(f.card.id).status, 'pending')
      assert.equal(f.repo.search(query).status, 'no-hit')
    } finally { f.close() }
  }
})

test('解析器返回布尔、Promise、肯定文本或抛错均不写入专审', () => {
  for (const callback of [
    () => true, () => Promise.resolve(true), () => '已通过',
    () => { throw new Error('专审服务故障') },
  ]) {
    const f = fixture(callback as unknown as KnowledgeOptions['resolveSpecialistReview'])
    try {
      assert.throws(() => f.repo.review(f.card.id, f.request))
      assert.equal(f.repo.get(f.card.id).status, 'pending')
    } finally { f.close() }
  }
})

test('不能复用其他候选的专审 attempt 或 child，可信 reject 不被调用方提升', () => {
  const f = fixture(result)
  try {
    f.repo.review(f.card.id, f.request)
    const next = f.repo.propose({ ...input, solution: '第二方案' })
    assert.throws(() => f.repo.review(next.id, { ...f.request, candidateId: next.id, bodyHash: next.bodyHash }), /重复/)
    assert.equal(f.repo.get(next.id).status, 'pending')
    assert.throws(() => f.repo.review(f.card.id, f.request), /不可覆盖/)
    const reuse = new KnowledgeRepository(f.directory, { ...f.options,
      resolveSpecialistReview: (request, subject) => ({
        ...result(request, subject), childId: 'child:attempt', reviewerId: 'child:attempt',
      }),
    })
    try {
      assert.throws(() => reuse.review(next.id, { candidateId: next.id, bodyHash: next.bodyHash, attemptId: 'different' }), /重复/)
    } finally { reuse.close() }
    const peer = new KnowledgeRepository(f.directory, { ...f.options,
      resolveSpecialistReview: (request, subject) => ({ ...result(request, subject), verdict: 'reject' }),
    })
    try {
      peer.review(next.id, { candidateId: next.id, bodyHash: next.bodyHash, attemptId: 'reject-attempt' })
      assert.equal(peer.get(next.id).status, 'rejected')
      assert.throws(() => peer.approve(next.id, approval), /审查/)
    } finally { peer.close() }
  } finally { f.close() }
})

test('专审解析器接收冻结请求和正文，返回值后续修改不影响持久合同', () => {
  let saved: KnowledgeSpecialistResult | undefined
  const f = fixture((request, subject) => {
    assert.ok(Object.isFrozen(request))
    assert.ok(Object.isFrozen(subject))
    assert.ok(Object.isFrozen(subject.body.source))
    assert.equal(Reflect.set(subject.body, 'failure', '修改副本'), false)
    saved = result(request, subject)
    return saved
  })
  try {
    f.repo.review(f.card.id, f.request)
    saved!.verdict = 'reject'
    saved!.evidence.push('外部追加')
    assert.equal(f.repo.get(f.card.id).review?.verdict, 'pass')
    assert.deepEqual(f.repo.get(f.card.id).review?.evidence, ['专项结果正文'])
  } finally { f.close() }
})

test('专审写入失败原子回滚，可重试且审批只见完整已持久合同', () => {
  const f = fixture(result)
  const db = new DatabaseSync(join(f.directory, 'knowledge.sqlite'))
  try {
    db.exec("CREATE TRIGGER fail_specialist BEFORE INSERT ON specialist_reviews BEGIN SELECT RAISE(ABORT,'specialist failed'); END")
    assert.throws(() => f.repo.review(f.card.id, f.request), /specialist failed/)
    assert.equal(f.repo.get(f.card.id).status, 'pending')
    assert.throws(() => f.repo.approve(f.card.id, approval), /审查/)
    db.exec('DROP TRIGGER fail_specialist')
    f.repo.review(f.card.id, f.request)
    f.repo.approve(f.card.id, approval)
    const candidate = f.repo.get(f.card.id)
    assert.equal(candidate.approval?.bodyHash, f.card.bodyHash)
    assert.equal(candidate.approval?.reviewAttemptId, f.request.attemptId)
    assert.throws(() => db.exec('DELETE FROM specialist_reviews'), /immutable/)
    assert.throws(() => db.exec("UPDATE specialist_reviews SET body='{}'"), /immutable/)
  } finally { db.close(); f.close() }
})

test('v1 普通评审及旧用户批准只保留原记录，不可自动升级为可信入库', () => {
  const f = fixture(result)
  const db = new DatabaseSync(join(f.directory, 'knowledge.sqlite'))
  try {
    db.prepare('INSERT INTO reviews VALUES(?,?)').run(f.card.id, JSON.stringify({
      reviewerId: 'task-review-child', verdict: 'pass', reason: '普通评审', evidence: ['task'], at: new Date(now).toISOString(),
    }))
    db.prepare('INSERT INTO user_decisions VALUES(?,?,?,?)').run(f.card.id, 'approve', 'old-click',
      JSON.stringify({ ...approval, authorizationId: 'old-click', at: new Date(now).toISOString() }))
    db.exec('PRAGMA user_version=1')
    f.repo.close()
    const peer = new KnowledgeRepository(f.directory, f.options)
    try {
      assert.equal(peer.get(f.card.id).status, 'pending')
      assert.equal(peer.search(query).status, 'no-hit')
      assert.throws(() => peer.approve(f.card.id, approval), /审查/)
      peer.review(f.card.id, f.request)
      assert.equal(peer.get(f.card.id).status, 'reviewed')
      assert.equal(peer.search(query).status, 'no-hit')
      assert.equal(db.prepare('SELECT COUNT(*) AS count FROM reviews').get()?.count, 1)
      assert.equal(db.prepare('SELECT COUNT(*) AS count FROM user_decisions').get()?.count, 1)
      assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, 2)
    } finally { peer.close() }
  } finally { db.close(); f.close() }
})

test('持久引用正文损坏不得成为恢复回放或已通过证据', () => {
  const f = fixture(result)
  const db = new DatabaseSync(join(f.directory, 'knowledge.sqlite'))
  try {
    f.repo.review(f.card.id, f.request)
    f.repo.approve(f.card.id, approval)
    const log = f.repo.search(query)
    log.hits[0]!.citation = { ...log.hits[0]!.citation, solution: '伪造正文' }
    db.exec('DROP TRIGGER immutable_retrieval_logs_UPDATE')
    db.prepare('UPDATE retrieval_logs SET body=? WHERE id=?').run(JSON.stringify(log), log.id)
    assert.throws(() => f.repo.retrievalLogs(query), /引用.*损坏/)
  } finally { db.close(); f.close() }
})
