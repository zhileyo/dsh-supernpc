import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { spawnSync } from 'node:child_process'
import { KnowledgeRepository, knowledgeFingerprint, type CandidateInput, type NegativeInput,
  type KnowledgeReview, type KnowledgeSpecialistResult } from '../src/knowledge.ts'

const time = Date.parse('2026-11-23T00:00:00.000Z')
const source = { taskId: 'task-1', round: 1, negativeFingerprint: knowledgeFingerprint('失败原文') }
const negative: NegativeInput = { ...source, scope: 'repo-a', defectFingerprint: 'unsafe-reset', body: '失败原文' }
const input: CandidateInput = {
  source, submittedBy: 'worker', scenario: 'SQLite 并发写入', failure: '旧快照覆盖',
  cause: '缺少版本条件', solution: '使用原子事务和版本条件', conditions: '同仓 SQLite 版本写入',
  keywords: ['SQLite', '版本'], expiresAt: '2027-01-01T00:00:00.000Z',
}
const query = { taskId: 'task-2', round: 1, scope: 'repo-a', text: 'SQLite 版本冲突' }
const specialistResults = new WeakMap<KnowledgeRepository, Map<string, KnowledgeSpecialistResult>>()

function fixture(authorized = true) {
  const directory = mkdtempSync(join(tmpdir(), 'onenpc-knowledge-'))
  let now = time
  const results = new Map<string, KnowledgeSpecialistResult>()
  const options = {
    clock: () => now,
    resolveSpecialistReview: (request: { attemptId: string }) => results.get(request.attemptId),
    authorizeUser: authorized
      ? (request: { userId: string; authorizationId: string }) =>
        request.userId === 'user' && ['trusted-click', 'second-click'].includes(request.authorizationId)
      : undefined,
  }
  const repo = new KnowledgeRepository(directory, options)
  specialistResults.set(repo, results)
  return { directory, repo, options, setTime: (value: number) => { now = value },
    close: () => { repo.close(); rmSync(directory, { recursive: true, force: true }) } }
}

function reviewed(repo: KnowledgeRepository) {
  repo.recordNegative(negative)
  const card = repo.propose(input)
  specialist(repo, card.id, { reviewerId: 'historian', verdict: 'pass', reason: '核对来源和适用条件', evidence: ['独立验证日志'] })
  return card
}

// 仅测试合同解析与持久绑定；不是宿主真实独立模型能力的验收证据。
function specialist(repo: KnowledgeRepository, candidateId: string, result: KnowledgeReview) {
  const subject = repo.reviewSubject(candidateId)
  const attemptId = `specialist:${candidateId}`
  const childId = `${result.reviewerId}:${candidateId}`
  specialistResults.get(repo)!.set(attemptId, {
    ...result, reviewerId: childId, candidateId, bodyHash: subject.bodyHash, attemptId,
    purpose: 'knowledge-candidate-review', role: 'knowledge',
    source: { ...subject.body.source }, scope: subject.body.scope,
    rootId: 'root', childId, messageId: `message:${candidateId}`, independentOf: [subject.body.submittedBy],
    completedAt: new Date(time).toISOString(),
  })
  return repo.review(candidateId, { candidateId, bodyHash: subject.bodyHash, attemptId })
}

const approval = { userId: 'user', authorizationId: 'trusted-click', reason: '用户确认独立验证及适用面' }

test('经验候选分页限定来源旨意，跨页不丢失且非法游标拒绝', () => {
  const f = fixture()
  try {
    f.repo.recordNegative(negative)
    const first = f.repo.propose(input)
    const second = f.repo.propose({ ...input, solution: '增加冲突检测' })
    const foreign = { ...negative, taskId: 'foreign' }
    f.repo.recordNegative(foreign)
    f.repo.propose({ ...input, source: { ...source, taskId: 'foreign' } })
    const page = f.repo.listForTask(source.taskId, { limit: 1 })
    assert.equal(page.items.length, 1)
    assert.ok(page.nextCursor)
    const next = f.repo.listForTask(source.taskId, { limit: 1, cursor: page.nextCursor! })
    assert.deepEqual(new Set([...page.items, ...next.items].map(c => c.id)), new Set([first.id, second.id]))
    assert.equal(next.nextCursor, null)
    assert.throws(() => f.repo.listForTask(source.taskId, { cursor: 'unknown' }), /游标/)
  } finally { f.close() }
})

test('候选和审查不自动生效，只有独立且已授权用户批准可检索', () => {
  const f = fixture()
  try {
    f.repo.recordNegative(negative)
    const card = f.repo.propose(input)
    assert.equal(f.repo.search(query).status, 'no-hit')
    assert.throws(() => f.repo.approve(card.id, approval), /审查/)
    assert.throws(() => f.repo.review(card.id, { reviewerId: 'worker', verdict: 'pass', reason: '通过', evidence: ['日志'] }), /专审合同/)
    specialist(f.repo, card.id, { reviewerId: 'historian', verdict: 'pass', reason: '已核对', evidence: ['日志'] })
    assert.equal(f.repo.search(query).status, 'no-hit')
    assert.throws(() => f.repo.approve(card.id, { ...approval, userId: 'worker' }), /独立|授权/)
    assert.throws(() => f.repo.approve(card.id, { ...approval, authorizationId: 'model-says-approved' }), /授权/)
    f.repo.approve(card.id, approval)
    const result = f.repo.search(query)
    assert.equal(result.status, 'hit')
    assert.equal(result.hits[0]?.citation.candidateId, card.id)
    assert.deepEqual(result.hits[0]?.citation.source, source)
    assert.equal(result.hits[0]?.citation.approval.userId, 'user')
    assert.equal(f.repo.get(card.id).status, 'approved')
  } finally { f.close() }
})

test('没有可信用户授权器时即使声明用户身份也不能入库', () => {
  const f = fixture(false)
  try {
    const card = reviewed(f.repo)
    assert.throws(() => f.repo.approve(card.id, approval), /授权/)
    assert.equal(f.repo.search(query).hits.length, 0)
  } finally { f.close() }
})

test('候选须关联已保存的真实负证据，来源去重且不可覆盖', () => {
  const f = fixture()
  try {
    assert.throws(() => f.repo.propose(input), /负证据/)
    assert.throws(() => f.repo.recordNegative({ ...negative, body: '替换原文' }), /指纹/)
    const first = f.repo.recordNegative(negative)
    assert.deepEqual(f.repo.recordNegative(negative), first)
    assert.throws(() => f.repo.recordNegative({ ...negative, defectFingerprint: 'different' }), /冲突/)
    const card = f.repo.propose(input)
    assert.equal(f.repo.propose(input).id, card.id)
    assert.equal(f.repo.recurrence('repo-a', 'unsafe-reset').occurrences, 1)
  } finally { f.close() }
})

test('关键词全部满足并返回原文匹配证据，隔离作用域，次数来自命中日志', () => {
  const f = fixture()
  try {
    const card = reviewed(f.repo)
    f.repo.approve(card.id, approval)
    assert.equal(f.repo.search({ ...query, text: '仅 SQLite' }).status, 'no-hit')
    assert.equal(f.repo.search({ ...query, scope: 'repo-b' }).status, 'no-hit')
    const first = f.repo.search({ ...query, text: 'sqlite 版本冲突' })
    assert.equal(first.hits[0]?.retrievalCount, 1)
    assert.deepEqual(first.hits[0]?.matchedKeywords.map(match => match.keyword), ['SQLite', '版本'])
    assert.deepEqual(first.hits[0]?.applicabilityEvidence.map(match => match.field), ['scenario', 'conditions'])
    for (const match of first.hits[0]!.applicabilityEvidence) {
      assert.equal(first.hits[0]!.candidate[match.field].slice(match.start, match.end), match.text)
    }
    for (const match of first.hits[0]!.matchedKeywords) {
      assert.equal(first.text.slice(match.start, match.end), match.text)
    }
    assert.equal(f.repo.search(query).hits[0]?.retrievalCount, 2)
  } finally { f.close() }
})

test('未检索、无命中和命中分别持久记录，不把检索冒充回放', () => {
  const f = fixture()
  try {
    assert.equal(f.repo.retrievalState(query).status, 'not-searched')
    f.repo.recordNotSearched(query, '本轮尚未开工')
    f.repo.search(query)
    const card = reviewed(f.repo)
    f.repo.approve(card.id, approval)
    f.repo.search(query)
    assert.deepEqual(f.repo.retrievalLogs(query).map(log => log.status), ['not-searched', 'no-hit', 'hit'])
    assert.equal(f.repo.retrievalState(query).status, 'hit')
    assert.equal(f.repo.retrievalLogs({ ...query, round: 2 }).length, 0)
    assert.equal(f.repo.retrievalLogs(query)[0]?.reason, '本轮尚未开工')
  } finally { f.close() }
})

test('复发按同作用域缺陷历史负证据派生，跨轮跨任务不清零，重复导入不增计', () => {
  const f = fixture()
  try {
    f.repo.recordNegative(negative)
    f.repo.recordNegative({ ...negative, round: 2 })
    f.repo.recordNegative({ ...negative, taskId: 'task-2' })
    f.repo.recordNegative({ ...negative, taskId: 'task-2' })
    f.repo.recordNegative({ ...negative, taskId: 'task-3', scope: 'repo-b' })
    const stats = f.repo.recurrence('repo-a', 'unsafe-reset')
    assert.equal(stats.occurrences, 3)
    assert.equal(stats.recurrences, 2)
    assert.equal(stats.taskCount, 2)
    assert.deepEqual(stats.evidence.map(e => [e.taskId, e.round]), [['task-1', 1], ['task-1', 2], ['task-2', 1]])
    assert.equal(f.repo.recurrence('repo-a', 'unknown').occurrences, 0)
  } finally { f.close() }
})

test('真实临时 SQLite 关闭重开恢复候选、批准、引用次数和历史复发', () => {
  const f = fixture()
  let reopened: KnowledgeRepository | undefined
  try {
    const card = reviewed(f.repo)
    f.repo.approve(card.id, approval)
    f.repo.search(query)
    f.repo.recordNegative({ ...negative, round: 2 })
    f.repo.close()
    reopened = new KnowledgeRepository(f.directory, f.options)
    assert.equal(reopened.get(card.id).status, 'approved')
    assert.equal(reopened.search(query).hits[0]?.retrievalCount, 2)
    assert.equal(reopened.recurrence('repo-a', 'unsafe-reset').recurrences, 1)
    assert.equal(reopened.retrievalLogs(query).length, 2)
  } finally { reopened?.close(); f.close() }
})

test('拒绝候选不能批准，退役和过期排除检索但保留证据与历史次数', () => {
  const f = fixture()
  try {
    f.repo.recordNegative(negative)
    const rejected = f.repo.propose({ ...input, solution: '未经验证的解法' })
    specialist(f.repo, rejected.id, { reviewerId: 'historian', verdict: 'reject', reason: '无验证', evidence: ['失败日志'] })
    assert.throws(() => f.repo.approve(rejected.id, approval), /审查/)
    const card = reviewed(f.repo)
    f.repo.approve(card.id, approval)
    f.repo.search(query)
    f.setTime(Date.parse(input.expiresAt!))
    assert.equal(f.repo.search(query).status, 'no-hit')
    f.setTime(time)
    f.repo.retire(card.id, approval)
    assert.equal(f.repo.search(query).status, 'no-hit')
    assert.equal(f.repo.get(card.id).status, 'retired')
    assert.equal(f.repo.recurrence('repo-a', 'unsafe-reset').occurrences, 1)
    assert.throws(() => f.repo.approve(card.id, approval), /审查/)
  } finally { f.close() }
})

test('运行时安全验证拒绝空字段、控制字符、越界轮次及模型注入的状态', () => {
  const f = fixture()
  try {
    f.repo.recordNegative(negative)
    for (const change of [
      { scenario: '' }, { cause: '\u0000' },
      { keywords: [] }, { keywords: ['SQLite', 'sqlite'] }, { keywords: ['x\u202ey'] },
      { expiresAt: 'bad-date' }, { status: 'approved' },
      { source: { ...source, round: 0 } }, { source: { ...source, round: 1.5 } },
      { source: { ...source, taskId: '../task' } }, { submittedBy: { role: 'user' } },
    ]) assert.throws(() => f.repo.propose({ ...input, ...change } as CandidateInput))
    assert.throws(() => f.repo.search({ ...query, text: '\u0000' }))
    assert.throws(() => f.repo.search({ ...query, limit: 0 }))
    assert.throws(() => f.repo.search({ ...query, limit: 101 }))
    assert.equal(f.repo.retrievalLogs(query).length, 0)
  } finally { f.close() }
})

test('经验正文、关键词与来源负证据超过旧上限时完整保存', () => {
  const f = fixture()
  try {
    const body = '失败原文\n'.repeat(21000)
    const fingerprint = knowledgeFingerprint(body)
    const keyword = '场景词'.repeat(100)
    const long = '完整经验\n'.repeat(20000)
    f.repo.recordNegative({ ...negative, negativeFingerprint: fingerprint, body })
    const card = f.repo.propose({ ...input, source: { ...source, negativeFingerprint: fingerprint },
      scenario: keyword + long, failure: long, cause: long, solution: long,
      conditions: keyword + long, keywords: [keyword] })
    const restored = f.repo.get(card.id)
    assert.equal(restored.solution, long)
    assert.deepEqual(restored.keywords, [keyword])
    assert.equal(restored.source.negativeFingerprint, fingerprint)
  } finally { f.close() }
})

test('审查不能二次覆盖，旧批准和重复授权标识不能改变另一候选', () => {
  const f = fixture()
  try {
    const card = reviewed(f.repo)
    assert.throws(() => specialist(f.repo, card.id, { reviewerId: 'other', verdict: 'pass', reason: '替换', evidence: ['日志'] }), /审查/)
    f.repo.approve(card.id, approval)
    assert.throws(() => f.repo.approve(card.id, approval), /审查/)
    const second = f.repo.propose({ ...input, solution: '另一验证解法' })
    specialist(f.repo, second.id, { reviewerId: 'historian', verdict: 'pass', reason: '验证', evidence: ['日志'] })
    assert.throws(() => f.repo.approve(second.id, approval), /授权.*重复/)
    assert.equal(f.repo.get(second.id).status, 'reviewed')
  } finally { f.close() }
})

test('可注入时钟用于持久记录，非法时钟拒绝写入', () => {
  const f = fixture()
  try {
    const card = reviewed(f.repo)
    assert.equal(card.createdAt, new Date(time).toISOString())
    f.setTime(NaN)
    assert.throws(() => f.repo.search(query), /时钟/)
    assert.equal(f.repo.retrievalLogs(query).length, 0)
  } finally { f.close() }
})

test('SQLite 参数化处理正文，不修改 Store 主台账', () => {
  const f = fixture()
  const db = new DatabaseSync(join(f.directory, 'state.sqlite'))
  try {
    db.exec('CREATE TABLE sentinel(value TEXT); INSERT INTO sentinel VALUES (\'unchanged\')')
    const body = "'); DROP TABLE negative_evidence; --"
    f.repo.recordNegative({ ...negative, body, negativeFingerprint: knowledgeFingerprint(body) })
    assert.equal(f.repo.recurrence('repo-a', 'unsafe-reset').occurrences, 1)
    assert.equal(db.prepare('SELECT value FROM sentinel').get()?.value, 'unchanged')
  } finally { db.close(); f.close() }
})

test('适用关键词必须能在场景或适用条件回查，不能仅来自失败或解法', () => {
  const f = fixture()
  try {
    f.repo.recordNegative(negative)
    assert.throws(() => f.repo.propose({ ...input, keywords: ['原子事务'] }), /适用关键词.*依据/)
    assert.throws(() => f.repo.propose({ ...input, keywords: [' SQLite '] }), /适用关键词/)
    const card = f.repo.propose(input)
    assert.deepEqual(card.keywords, input.keywords)
  } finally { f.close() }
})

test('两个真实 SQLite 连接共享引用次数及裁决，旧快照不能重新批准', () => {
  const f = fixture()
  const peer = new KnowledgeRepository(f.directory, f.options)
  try {
    const card = reviewed(f.repo)
    f.repo.approve(card.id, approval)
    assert.equal(peer.search(query).hits[0]?.retrievalCount, 1)
    assert.equal(f.repo.search(query).hits[0]?.retrievalCount, 2)
    peer.retire(card.id, approval)
    assert.equal(f.repo.search(query).status, 'no-hit')
    assert.throws(() => f.repo.approve(card.id, approval), /审查/)
    assert.equal(f.repo.get(card.id).status, 'retired')
  } finally { peer.close(); f.close() }
})

test('SQLite 触发器禁止清零历史，失败写入同时回滚日志和次数', () => {
  const f = fixture()
  const db = new DatabaseSync(join(f.directory, 'knowledge.sqlite'))
  try {
    const card = reviewed(f.repo)
    f.repo.approve(card.id, approval)
    assert.throws(() => db.exec('DELETE FROM negative_evidence'), /immutable/)
    assert.throws(() => db.exec("UPDATE candidates SET body='{}'"), /immutable/)
    db.exec("CREATE TRIGGER fail_hit BEFORE INSERT ON retrieval_hits BEGIN SELECT RAISE(ABORT,'injected failure'); END")
    assert.throws(() => f.repo.search(query), /injected failure/)
    assert.equal(f.repo.retrievalLogs(query).length, 0)
    db.exec('DROP TRIGGER fail_hit')
    assert.equal(f.repo.search(query).hits[0]?.retrievalCount, 1)
    assert.equal(f.repo.recurrence('repo-a', 'unsafe-reset').occurrences, 1)
  } finally { db.close(); f.close() }
})

test('可信授权回调接收完整候选和动作，返回非布尔或抛错不会写入批准', () => {
  const f = fixture()
  const peer = new KnowledgeRepository(f.directory, {
    clock: () => time,
    authorizeUser: (request, candidate) => {
      assert.equal(request.candidateId, candidate.id)
      assert.equal(request.action, 'approve')
      assert.deepEqual(candidate.source, source)
      assert.equal(candidate.review?.reviewerId, `historian:${candidate.id}`)
      assert.equal(request.bodyHash, candidate.bodyHash)
      assert.equal(request.reviewAttemptId, candidate.review?.specialist.attemptId)
      candidate.solution = '回调修改副本'
      throw new Error('授权服务失败')
    },
  })
  const asyncPeer = new KnowledgeRepository(f.directory, {
    authorizeUser: (() => Promise.resolve(true)) as unknown as NonNullable<typeof f.options.authorizeUser>,
  })
  try {
    const card = reviewed(f.repo)
    assert.throws(() => peer.approve(card.id, approval), /授权服务失败/)
    assert.throws(() => asyncPeer.approve(card.id, approval), /授权/)
    assert.equal(f.repo.get(card.id).status, 'reviewed')
    assert.equal(f.repo.get(card.id).solution, input.solution)
    assert.equal(f.repo.search(query).status, 'no-hit')
  } finally { asyncPeer.close(); peer.close(); f.close() }
})

test('独立 Node 进程可恢复批准、检索引用及复发，不依赖原进程授权器', () => {
  const f = fixture()
  try {
    const card = reviewed(f.repo)
    f.repo.approve(card.id, approval)
    f.repo.search(query)
    f.repo.recordNegative({ ...negative, taskId: 'task-new' })
    f.repo.close()
    const moduleUrl = new URL('../src/knowledge.ts', import.meta.url).href
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import { KnowledgeRepository } from ${JSON.stringify(moduleUrl)}
      const repo = new KnowledgeRepository(${JSON.stringify(f.directory)}, { clock: () => ${time} })
      try {
        const hit = repo.search(${JSON.stringify(query)}).hits[0]
        console.log(JSON.stringify({
          candidateId: hit.citation.candidateId, count: hit.retrievalCount,
          approval: hit.citation.approval.userId,
          recurrences: repo.recurrence('repo-a', 'unsafe-reset').recurrences,
        }))
      } finally { repo.close() }
    `], { encoding: 'utf8', timeout: 10_000 })
    assert.equal(result.status, 0, result.stderr || result.error?.message)
    assert.deepEqual(JSON.parse(result.stdout), { candidateId: card.id, count: 2, approval: 'user', recurrences: 1 })
  } finally { f.close() }
})

test('关键词按字面而非正则匹配，限额以实际返回引用计次且保留原文 Unicode 索引', () => {
  const f = fixture()
  try {
    f.repo.recordNegative(negative)
    const card = f.repo.propose({ ...input, scenario: 'C++ SQLite', keywords: ['C++', 'SQLite'] })
    specialist(f.repo, card.id, { reviewerId: 'historian', verdict: 'pass', reason: '已复核', evidence: ['验证'] })
    f.repo.approve(card.id, approval)
    const second = reviewed(f.repo)
    f.repo.approve(second.id, { ...approval, authorizationId: 'second-click' })
    const result = f.repo.search({ ...query, text: '𠮷 C++ SQLITE 版本', limit: 1 })
    assert.equal(result.hits.length, 1)
    assert.equal(result.hits[0]?.retrievalCount, 1)
    assert.equal(result.hits[0]?.matchedKeywords[0]?.start, 3)
    assert.equal(result.hits[0]?.matchedKeywords[0]?.text, 'C++')
    const next = f.repo.search({ ...query, text: 'C++ SQLite 版本' })
    assert.deepEqual(next.hits.map(hit => hit.retrievalCount), [2, 1])
  } finally { f.close() }
})
