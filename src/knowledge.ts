import { DatabaseSync } from 'node:sqlite'
import { mkdirSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'

export interface KnowledgeSource { taskId: string; round: number; negativeFingerprint: string }
export interface NegativeInput extends KnowledgeSource { scope: string; defectFingerprint: string; body: string }
export interface KnowledgeNegative extends NegativeInput { id: string; recordedAt: string }
export interface CandidateInput {
  source: KnowledgeSource
  submittedBy: string
  scenario: string
  failure: string
  cause: string
  solution: string
  conditions: string
  keywords: string[]
  expiresAt?: string
}
export interface KnowledgeReview {
  reviewerId: string
  verdict: 'pass' | 'reject'
  reason: string
  evidence: string[]
}
export interface KnowledgeBody extends CandidateInput { scope: string; defectFingerprint: string }
export type KnowledgeReadonly<T> = T extends object ? { readonly [K in keyof T]: KnowledgeReadonly<T[K]> } : T
export interface KnowledgeReviewRequest { candidateId: string; bodyHash: string; attemptId: string }
export interface KnowledgeReviewSubject {
  readonly candidateId: string
  readonly bodyHash: string
  readonly body: KnowledgeReadonly<KnowledgeBody>
}
/** 由宿主从持久的真实专审 attempt 解析，不允许用命令字段或普通 task review 合成。
 * independentOf 须包含提报身份和所有相关执行节点；宿主负责核对真实身份及独立 spawn。
 */
export interface KnowledgeSpecialistResult extends KnowledgeReview, KnowledgeReviewRequest {
  purpose: 'knowledge-candidate-review'
  role: 'knowledge'
  source: KnowledgeSource
  scope: string
  rootId: string
  childId: string
  messageId: string
  independentOf: string[]
  completedAt: string
}
export interface UserDecision { userId: string; authorizationId: string; reason: string }
export interface RecordedReview extends KnowledgeReview { at: string; specialist: KnowledgeSpecialistResult }
export interface RecordedDecision extends UserDecision { at: string; bodyHash: string; reviewAttemptId: string }
export interface KnowledgeCandidate extends CandidateInput {
  id: string
  bodyHash: string
  scope: string
  defectFingerprint: string
  createdAt: string
  status: 'pending' | 'reviewed' | 'rejected' | 'approved' | 'retired'
  review?: RecordedReview
  approval?: RecordedDecision
  retirement?: RecordedDecision
}
export interface RetrievalContext { taskId: string; round: number; scope: string }
export interface KnowledgeQuery extends RetrievalContext { text: string; limit?: number }
export interface KeywordEvidence { keyword: string; start: number; end: number; text: string }
export interface ApplicabilityEvidence extends KeywordEvidence { field: 'scenario' | 'conditions' }
export interface KnowledgeCitation extends KnowledgeReadonly<KnowledgeBody> {
  readonly candidateId: string
  readonly bodyHash: string
  readonly review: KnowledgeReadonly<RecordedReview>
  readonly approval: KnowledgeReadonly<RecordedDecision>
}
export interface KnowledgeHit {
  candidate: KnowledgeCandidate
  citation: KnowledgeCitation
  matchedKeywords: KeywordEvidence[]
  applicabilityEvidence: ApplicabilityEvidence[]
  retrievalCount: number
}
export interface RetrievalLog extends RetrievalContext {
  id: string
  at: string
  status: 'not-searched' | 'no-hit' | 'hit'
  text: string
  reason?: string
  hits: KnowledgeHit[]
}
export interface RecurrenceMetrics {
  scope: string
  defectFingerprint: string
  occurrences: number
  recurrences: number
  taskCount: number
  evidence: KnowledgeNegative[]
}
export interface KnowledgeOptions {
  clock?: () => number
  /** 仅可信宿主注入。按 attemptId 读已结且无错误的 role knowledge 真实独立节点，
   * 核对派发 version 的 candidateId/bodyHash、来源轮次、root/child/message 与实际结构化输出。
   * 不得信任请求里的身份、verdict 或普通任务评审。无此能力时拒绝专审，不回落模拟。
   * 同步解析已持久结果；异步模型调用应由 Pipeline 完成后再调用 review。
   */
  resolveSpecialistReview?: (
    request: KnowledgeReadonly<KnowledgeReviewRequest>,
    subject: KnowledgeReviewSubject,
  ) => KnowledgeSpecialistResult | undefined
  /** 只由可信宿主注入：校验独立用户操作及其绑定的候选内容，不能信任模型的 role/approved 字段。 */
  authorizeUser?: (
    request: UserDecision & { candidateId: string; action: 'approve' | 'retire'; bodyHash: string; reviewAttemptId: string },
    candidate: KnowledgeCandidate,
  ) => boolean
}

const controls = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/
function object(value: unknown, keys: string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) throw new Error('字段必须为普通对象')
  if (Object.keys(value).some(key => !keys.includes(key))) throw new Error('未知字段，拒绝注入状态或权限')
  if (Object.values(Object.getOwnPropertyDescriptors(value)).some(field => !('value' in field))) throw new Error('字段不能包含访问器')
  return value as Record<string, unknown>
}
function text(value: unknown, name: string, max?: number): string {
  if (typeof value !== 'string' || !value.trim() || max !== undefined && value.length > max || controls.test(value)) throw new Error(`${name}字段无效`)
  return value
}
function id(value: unknown, name: string): string {
  const result = text(value, name, 160)
  if (!/^[A-Za-z0-9][A-Za-z0-9._:@-]*$/.test(result)) throw new Error(`${name}标识无效`)
  return result
}
function round(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1) throw new Error('轮次必须为正安全整数')
  return value as number
}
function date(value: unknown): string {
  const result = text(value, '日期', 24)
  const at = Date.parse(result)
  if (!Number.isFinite(at) || new Date(at).toISOString() !== result) throw new Error('日期必须为规范 ISO 时间')
  return result
}
function strings(value: unknown, name: string, max: number | undefined, size: number): string[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > size) throw new Error(`${name}列表无效`)
  const result = value.map(item => text(item, name, max))
  if (new Set(result.map(item => item.toLowerCase().trim())).size !== result.length) throw new Error(`${name}不能重复`)
  return result
}
function source(value: unknown): KnowledgeSource {
  const row = object(value, ['taskId', 'round', 'negativeFingerprint'])
  const fingerprint = text(row.negativeFingerprint, '负证据指纹', 64)
  if (!/^[a-f0-9]{64}$/.test(fingerprint)) throw new Error('负证据指纹必须为 SHA-256')
  return { taskId: id(row.taskId, '任务'), round: round(row.round), negativeFingerprint: fingerprint }
}
function context(value: unknown): RetrievalContext {
  const row = object(value, ['taskId', 'round', 'scope', 'text', 'limit'])
  return { taskId: id(row.taskId, '任务'), round: round(row.round), scope: id(row.scope, '作用域') }
}
function decision(value: unknown): UserDecision {
  const row = object(value, ['userId', 'authorizationId', 'reason'])
  return { userId: id(row.userId, '用户'), authorizationId: id(row.authorizationId, '授权'), reason: text(row.reason, '批准理由') }
}
function candidateInput(value: unknown): CandidateInput {
  const row = object(value, ['source', 'submittedBy', 'scenario', 'failure', 'cause', 'solution', 'conditions', 'keywords', 'expiresAt'])
  const input: CandidateInput = {
    source: source(row.source), submittedBy: id(row.submittedBy, '提报人'),
    scenario: text(row.scenario, '场景'), failure: text(row.failure, '失败做法'),
    cause: text(row.cause, '原因'), solution: text(row.solution, '解法'), conditions: text(row.conditions, '适用条件'),
    keywords: strings(row.keywords, '适用关键词', undefined, 32),
    ...(row.expiresAt === undefined ? {} : { expiresAt: date(row.expiresAt) }),
  }
  applicability(input)
  return input
}
function reviewInput(value: unknown): KnowledgeReview {
  const row = object(value, ['reviewerId', 'verdict', 'reason', 'evidence'])
  if (row.verdict !== 'pass' && row.verdict !== 'reject') throw new Error('审查结论无效')
  return { reviewerId: id(row.reviewerId, '审查人'), verdict: row.verdict,
    reason: text(row.reason, '审查理由'), evidence: strings(row.evidence, '审查证据', undefined, 32) }
}
function hash(value: unknown): string {
  const result = text(value, '正文哈希', 64)
  if (!/^[a-f0-9]{64}$/.test(result)) throw new Error('正文哈希必须为 SHA-256')
  return result
}
function reviewRequest(value: unknown): KnowledgeReviewRequest {
  const row = object(value, ['candidateId', 'bodyHash', 'attemptId'])
  return { candidateId: id(row.candidateId, '候选'), bodyHash: hash(row.bodyHash), attemptId: id(row.attemptId, '专审执行') }
}
function specialistResult(value: unknown): KnowledgeSpecialistResult {
  const row = object(value, ['candidateId', 'bodyHash', 'attemptId', 'purpose', 'role', 'source', 'scope',
    'rootId', 'childId', 'messageId', 'independentOf', 'completedAt', 'reviewerId', 'verdict', 'reason', 'evidence'])
  if (row.purpose !== 'knowledge-candidate-review' || row.role !== 'knowledge') throw new Error('结果不是知识候选专审合同')
  return {
    ...reviewRequest({ candidateId: row.candidateId, bodyHash: row.bodyHash, attemptId: row.attemptId }),
    ...reviewInput({ reviewerId: row.reviewerId, verdict: row.verdict, reason: row.reason, evidence: row.evidence }),
    purpose: row.purpose, role: row.role, source: source(row.source), scope: id(row.scope, '作用域'),
    rootId: id(row.rootId, '根节点'), childId: id(row.childId, '独立节点'), messageId: id(row.messageId, '节点消息'),
    independentOf: strings(row.independentOf, '独立身份', 160, 100).map(item => id(item, '独立身份')),
    completedAt: date(row.completedAt),
  }
}
function candidateBody(candidate: KnowledgeCandidate): KnowledgeBody {
  return {
    ...candidateInput({
      source: candidate.source, submittedBy: candidate.submittedBy, scenario: candidate.scenario,
      failure: candidate.failure, cause: candidate.cause, solution: candidate.solution, conditions: candidate.conditions,
      keywords: candidate.keywords, ...(candidate.expiresAt === undefined ? {} : { expiresAt: candidate.expiresAt }),
    }),
    scope: candidate.scope, defectFingerprint: candidate.defectFingerprint,
  }
}
function freeze<T>(value: T): KnowledgeReadonly<T> {
  if (value && typeof value === 'object') {
    for (const item of Object.values(value)) freeze(item)
    Object.freeze(value)
  }
  return value as KnowledgeReadonly<T>
}
function validateSpecialist(result: KnowledgeSpecialistResult, subject: KnowledgeReviewSubject, at: string): void {
  if (result.candidateId !== subject.candidateId || result.bodyHash !== subject.bodyHash
    || JSON.stringify(result.source) !== JSON.stringify(subject.body.source) || result.scope !== subject.body.scope) {
    throw new Error('专审合同候选、正文哈希或来源不匹配')
  }
  if (result.reviewerId !== result.childId || result.childId === result.rootId
    || !result.independentOf.includes(subject.body.submittedBy)
    || result.independentOf.includes(result.childId) || result.childId === subject.body.submittedBy) {
    throw new Error('专审必须使用独立节点，不能提报或施工自审')
  }
  if (result.completedAt > at) throw new Error('专审结果尚未完成')
}

/** 对完整负证据原文求指纹；缺陷指纹另由宿主保持跨轮/跨任务一致，不从可清零封驳计数派生。 */
export function knowledgeFingerprint(body: string): string {
  return createHash('sha256').update(text(body, '负证据原文')).digest('hex')
}

/** 独立文件，不读写 Store 台账。调用方传 Store.directory，并在开工前 recordNotSearched/search。
 * 此 API 不验证模型内容的真实性；来源原文与用户身份必须由可信宿主传入/校验。
 * 检索命中不是已执行回放或已证明正确，引用不可当作验收通过证据。
 */
export class KnowledgeRepository {
  readonly directory: string
  private db: DatabaseSync
  private options: KnowledgeOptions
  private closed = false

  constructor(directory: string, options: KnowledgeOptions = {}) {
    text(directory, '目录', 4096)
    this.options = { ...options }
    mkdirSync(directory, { recursive: true })
    this.directory = realpathSync(directory)
    this.db = new DatabaseSync(join(this.directory, 'knowledge.sqlite'))
    try {
      this.db.exec('PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;')
      const version = this.db.prepare('PRAGMA user_version').get()!.user_version
      if (version !== 0 && version !== 1 && version !== 2) throw new Error('知识库格式不受支持')
      if (version === 0 && this.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").get()) throw new Error('未知知识库格式')
      this.db.exec(`
        BEGIN IMMEDIATE;
        CREATE TABLE IF NOT EXISTS negative_evidence(
          seq INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, task_id TEXT NOT NULL,
          round INTEGER NOT NULL CHECK(round>0), fingerprint TEXT NOT NULL,
          scope TEXT NOT NULL, defect TEXT NOT NULL, body TEXT NOT NULL, at TEXT NOT NULL,
          UNIQUE(task_id,round,fingerprint)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS negative_defect ON negative_evidence(scope,defect,seq);
        CREATE TABLE IF NOT EXISTS candidates(
          id TEXT PRIMARY KEY, negative_id TEXT NOT NULL REFERENCES negative_evidence(id),
          digest TEXT UNIQUE NOT NULL, body TEXT NOT NULL, at TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS reviews(
          candidate_id TEXT PRIMARY KEY REFERENCES candidates(id), body TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS specialist_reviews(
          candidate_id TEXT PRIMARY KEY REFERENCES candidates(id),
          attempt_id TEXT UNIQUE NOT NULL, child_id TEXT UNIQUE NOT NULL, body TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS user_decisions(
          candidate_id TEXT NOT NULL REFERENCES candidates(id),
          action TEXT NOT NULL CHECK(action IN ('approve','retire')),
          authorization_id TEXT NOT NULL, body TEXT NOT NULL,
          PRIMARY KEY(candidate_id,action), UNIQUE(action,authorization_id)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS retrieval_logs(
          seq INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, task_id TEXT NOT NULL,
          round INTEGER NOT NULL CHECK(round>0), scope TEXT NOT NULL, body TEXT NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS retrieval_context ON retrieval_logs(task_id,round,scope,seq);
        CREATE TABLE IF NOT EXISTS retrieval_hits(
          log_id TEXT NOT NULL REFERENCES retrieval_logs(id),
          candidate_id TEXT NOT NULL REFERENCES candidates(id),
          PRIMARY KEY(log_id,candidate_id)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS hit_candidate ON retrieval_hits(candidate_id);
        PRAGMA user_version=2;
        COMMIT;
      `)
      // 只追加的证据与裁决不得被 UPDATE/DELETE；归零和退役不擦除历史。
      for (const table of ['negative_evidence', 'candidates', 'reviews', 'specialist_reviews', 'user_decisions', 'retrieval_logs', 'retrieval_hits']) {
        for (const operation of ['UPDATE', 'DELETE']) {
          this.db.exec(`CREATE TRIGGER IF NOT EXISTS immutable_${table}_${operation}
            BEFORE ${operation} ON ${table} BEGIN SELECT RAISE(ABORT,'knowledge history is immutable'); END;`)
        }
      }
      if (this.db.prepare('PRAGMA quick_check').get()!.quick_check !== 'ok'
        || this.db.prepare('PRAGMA foreign_key_check').get()) throw new Error('知识库完整性检查失败')
    } catch (error) { this.db.close(); throw error }
  }

  private now(): string {
    const at = (this.options.clock ?? Date.now)()
    if (!Number.isSafeInteger(at) || at < 0 || at > 8_640_000_000_000_000) throw new Error('知识库时钟无效')
    return new Date(at).toISOString()
  }
  private transaction<T>(run: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try { const result = run(); this.db.exec('COMMIT'); return result }
    catch (error) { this.db.exec('ROLLBACK'); throw error }
  }
  private negative(row: Record<string, unknown>): KnowledgeNegative {
    const result: KnowledgeNegative = {
      id: id(row.id, '负证据'), taskId: id(row.task_id, '任务'), round: round(row.round),
      negativeFingerprint: text(row.fingerprint, '指纹', 64), scope: id(row.scope, '作用域'),
      defectFingerprint: id(row.defect, '缺陷'), body: text(row.body, '负证据原文'), recordedAt: date(row.at),
    }
    if (knowledgeFingerprint(result.body) !== result.negativeFingerprint) throw new Error('负证据指纹损坏')
    return result
  }

  recordNegative(value: NegativeInput): KnowledgeNegative {
    const row = object(value, ['taskId', 'round', 'negativeFingerprint', 'scope', 'defectFingerprint', 'body'])
    const origin = source({ taskId: row.taskId, round: row.round, negativeFingerprint: row.negativeFingerprint })
    const scope = id(row.scope, '作用域')
    const defect = id(row.defectFingerprint, '缺陷')
    const body = text(row.body, '负证据原文')
    if (knowledgeFingerprint(body) !== origin.negativeFingerprint) throw new Error('负证据原文与指纹不一致')
    return this.transaction(() => {
      const existing = this.db.prepare('SELECT * FROM negative_evidence WHERE task_id=? AND round=? AND fingerprint=?')
        .get(origin.taskId, origin.round, origin.negativeFingerprint)
      if (existing) {
        const saved = this.negative(existing)
        if (saved.scope !== scope || saved.defectFingerprint !== defect || saved.body !== body) throw new Error('负证据来源冲突，不可覆盖')
        return saved
      }
      const saved = { ...origin, scope, defectFingerprint: defect, body, id: randomUUID(), recordedAt: this.now() }
      this.db.prepare('INSERT INTO negative_evidence(id,task_id,round,fingerprint,scope,defect,body,at) VALUES(?,?,?,?,?,?,?,?)')
        .run(saved.id, saved.taskId, saved.round, saved.negativeFingerprint, scope, defect, body, saved.recordedAt)
      return saved
    })
  }

  propose(value: CandidateInput): KnowledgeCandidate {
    const input = candidateInput(value)
    return this.transaction(() => {
      const row = this.db.prepare('SELECT * FROM negative_evidence WHERE task_id=? AND round=? AND fingerprint=?')
        .get(input.source.taskId, input.source.round, input.source.negativeFingerprint)
      if (!row) throw new Error('候选来源负证据不存在')
      const origin = this.negative(row)
      const body = JSON.stringify(input)
      const digest = createHash('sha256').update(body).digest('hex')
      const existing = this.db.prepare('SELECT id FROM candidates WHERE digest=?').get(digest)
      if (existing) return this.get(String(existing.id))
      const candidateId = randomUUID()
      const at = this.now()
      if (input.expiresAt && input.expiresAt <= at) throw new Error('候选已过期')
      this.db.prepare('INSERT INTO candidates VALUES(?,?,?,?,?)').run(candidateId, origin.id, digest, body, at)
      return this.get(candidateId)
    })
  }

  listForTask(taskId: string, options: { cursor?: string; limit?: number } = {}): { items: KnowledgeCandidate[]; nextCursor: string | null } {
    id(taskId, '旨意')
    const limit = options.limit ?? 50
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error('候选分页限额无效')
    if (options.cursor !== undefined) {
      try {
        if (!options.cursor || this.get(options.cursor).source.taskId !== taskId) throw new Error('归属不符')
      } catch { throw new Error('候选游标无效或归属不符') }
    }
    const rows = this.db.prepare(`SELECT c.id FROM candidates c JOIN negative_evidence n ON c.negative_id=n.id
      WHERE n.task_id=? AND c.id>? ORDER BY c.id LIMIT ?`).all(taskId, options.cursor ?? '', limit + 1)
    const items = rows.slice(0, limit).map(row => this.get(String(row.id)))
    return { items, nextCursor: rows.length > limit ? items.at(-1)!.id : null }
  }

  get(candidateId: string): KnowledgeCandidate {
    id(candidateId, '候选')
    const row = this.db.prepare('SELECT * FROM candidates WHERE id=?').get(candidateId)
    if (!row) throw new Error('知识候选不存在')
    const input = candidateInput(JSON.parse(String(row.body)))
    const origin = this.negative(this.db.prepare('SELECT * FROM negative_evidence WHERE id=?').get(String(row.negative_id))!)
    if (JSON.stringify(input.source) !== JSON.stringify(originSource(origin))
      || createHash('sha256').update(String(row.body)).digest('hex') !== row.digest) throw new Error('候选来源或内容损坏')
    const result: KnowledgeCandidate = {
      ...input, id: candidateId, scope: origin.scope, defectFingerprint: origin.defectFingerprint,
      createdAt: date(row.at), status: 'pending', bodyHash: '',
    }
    result.bodyHash = createHash('sha256').update(JSON.stringify(candidateBody(result))).digest('hex')
    // v1 普通 review 与未绑定正文的旧批准只保留历史，不能升级成可信专审/入库。
    const reviewRow = this.db.prepare('SELECT * FROM specialist_reviews WHERE candidate_id=?').get(candidateId)
    if (reviewRow) {
      const saved = object(JSON.parse(String(reviewRow.body)), ['specialist', 'at'])
      const specialist = specialistResult(saved.specialist)
      const at = date(saved.at)
      validateSpecialist(specialist, this.subject(result), at)
      if (specialist.attemptId !== reviewRow.attempt_id || specialist.childId !== reviewRow.child_id) throw new Error('专审执行记录损坏')
      result.review = { reviewerId: specialist.reviewerId, verdict: specialist.verdict,
        reason: specialist.reason, evidence: [...specialist.evidence], specialist, at }
      result.status = result.review.verdict === 'pass' ? 'reviewed' : 'rejected'
    }
    for (const action of ['approve', 'retire'] as const) {
      const savedRow = this.db.prepare('SELECT body FROM user_decisions WHERE candidate_id=? AND action=?').get(candidateId, action)
      if (!savedRow) continue
      const saved = object(JSON.parse(String(savedRow.body)), ['userId', 'authorizationId', 'reason', 'at', 'bodyHash', 'reviewAttemptId'])
      if (saved.bodyHash === undefined && saved.reviewAttemptId === undefined) continue
      const { at, bodyHash, reviewAttemptId, ...fields } = saved
      const savedDecision = { ...decision(fields), at: date(at), bodyHash: hash(bodyHash), reviewAttemptId: id(reviewAttemptId, '专审执行') }
      if (!result.review || result.review.verdict !== 'pass' || savedDecision.userId === result.submittedBy
        || savedDecision.userId === result.review.reviewerId || savedDecision.bodyHash !== result.bodyHash
        || savedDecision.reviewAttemptId !== result.review.specialist.attemptId
        || (action === 'retire' && !result.approval)) throw new Error('独立批准记录损坏')
      if (action === 'approve') { result.approval = savedDecision; result.status = 'approved' }
      else { result.retirement = savedDecision; result.status = 'retired' }
    }
    return result
  }

  private subject(candidate: KnowledgeCandidate): KnowledgeReviewSubject {
    return freeze({ candidateId: candidate.id, bodyHash: candidate.bodyHash, body: candidateBody(candidate) })
  }
  reviewSubject(candidateId: string): KnowledgeReviewSubject { return this.subject(this.get(candidateId)) }
  private citation(candidate: KnowledgeCandidate): KnowledgeCitation {
    if (!candidate.review || candidate.review.verdict !== 'pass' || !candidate.approval) throw new Error('知识引用缺少可信专审与批准')
    return freeze({ ...candidateBody(candidate), candidateId: candidate.id, bodyHash: candidate.bodyHash,
      review: structuredClone(candidate.review), approval: structuredClone(candidate.approval) })
  }

  /** KnowledgeReview 仅保留调用点类型兼容，运行时拒绝；请传专审 attempt 合同引用。 */
  review(candidateId: string, value: KnowledgeReviewRequest | KnowledgeReview): KnowledgeCandidate {
    if (value && typeof value === 'object' && ('verdict' in value || 'reviewerId' in value)) throw new Error('缺少候选专审合同，不能使用调用方审查结论')
    const input = reviewRequest(value)
    return this.transaction(() => {
      const candidate = this.get(candidateId)
      if (candidate.status !== 'pending') throw new Error('候选已审查，不可覆盖')
      if (input.candidateId !== candidateId || input.bodyHash !== candidate.bodyHash) throw new Error('专审合同候选或正文哈希不匹配')
      const subject = this.subject(candidate)
      const resolved = this.options.resolveSpecialistReview?.(freeze({ ...input }), subject)
      if (!resolved) throw new Error('缺少可信候选专审结果')
      const specialist = specialistResult(resolved)
      const at = this.now()
      validateSpecialist(specialist, subject, at)
      if (specialist.attemptId !== input.attemptId) throw new Error('专审合同执行不匹配')
      if (this.db.prepare('SELECT 1 FROM specialist_reviews WHERE attempt_id=? OR child_id=?').get(specialist.attemptId, specialist.childId)) {
        throw new Error('专审执行或独立节点重复，拒绝重放')
      }
      this.db.prepare('INSERT INTO specialist_reviews VALUES(?,?,?,?)')
        .run(candidateId, specialist.attemptId, specialist.childId, JSON.stringify({ specialist, at }))
      return this.get(candidateId)
    })
  }
  approve(candidateId: string, value: UserDecision): KnowledgeCandidate { return this.userDecision(candidateId, 'approve', value) }
  retire(candidateId: string, value: UserDecision): KnowledgeCandidate { return this.userDecision(candidateId, 'retire', value) }
  private userDecision(candidateId: string, action: 'approve' | 'retire', value: UserDecision): KnowledgeCandidate {
    const input = decision(value)
    return this.transaction(() => {
      const candidate = this.get(candidateId)
      if ((action === 'approve' && candidate.status !== 'reviewed') || (action === 'retire' && candidate.status !== 'approved')) {
        throw new Error('候选审查或批准状态不允许此次裁决')
      }
      if (input.userId === candidate.submittedBy || input.userId === candidate.review?.reviewerId) throw new Error('用户批准必须独立于提报和审查')
      const at = this.now()
      if (action === 'approve' && candidate.expiresAt && candidate.expiresAt <= at) throw new Error('候选已过期')
      if (this.db.prepare('SELECT 1 FROM user_decisions WHERE action=? AND authorization_id=?').get(action, input.authorizationId)) {
        throw new Error('用户授权标识重复，拒绝重放')
      }
      // 向授权器提供副本，持久内容不受回调修改；Promise、肯定文本或缺失授权器都不是 true。
      const binding = { bodyHash: candidate.bodyHash, reviewAttemptId: candidate.review!.specialist.attemptId }
      if (this.options.authorizeUser?.({ ...input, candidateId, action, ...binding }, structuredClone(candidate)) !== true) throw new Error('缺少可信用户授权')
      this.db.prepare('INSERT INTO user_decisions VALUES(?,?,?,?)')
        .run(candidateId, action, input.authorizationId, JSON.stringify({ ...input, at, ...binding }))
      return this.get(candidateId)
    })
  }

  recordNotSearched(value: RetrievalContext, reason: string): RetrievalLog {
    const input = context(value)
    const detail = text(reason, '未检索原因')
    return this.transaction(() => this.appendRetrieval({ ...input, id: randomUUID(), at: this.now(),
      status: 'not-searched', text: '', reason: detail, hits: [] }))
  }
  search(value: KnowledgeQuery): RetrievalLog {
    const row = object(value, ['taskId', 'round', 'scope', 'text', 'limit'])
    const input = context({ taskId: row.taskId, round: row.round, scope: row.scope })
    const body = text(row.text, '检索上下文')
    const limit = row.limit === undefined ? 5 : row.limit
    if (!Number.isSafeInteger(limit) || (limit as number) < 1 || (limit as number) > 100) throw new Error('检索数量须在 1～100 之间')
    return this.transaction(() => {
      const at = this.now()
      const hits: KnowledgeHit[] = []
      const rows = this.db.prepare(`SELECT c.id FROM candidates c JOIN negative_evidence n ON c.negative_id=n.id
        JOIN user_decisions a ON a.candidate_id=c.id AND a.action='approve'
        WHERE n.scope=? AND NOT EXISTS(SELECT 1 FROM user_decisions r WHERE r.candidate_id=c.id AND r.action='retire')
        ORDER BY c.rowid`).all(input.scope)
      for (const row of rows) {
        const candidate = this.get(String(row.id))
        if (candidate.status !== 'approved' || (candidate.expiresAt && candidate.expiresAt <= at)) continue
        const matchedKeywords = matchKeywords(body, candidate.keywords)
        if (!matchedKeywords) continue
        const count = this.db.prepare('SELECT COUNT(*) AS count FROM retrieval_hits WHERE candidate_id=?').get(candidate.id)!
        hits.push({
          candidate, matchedKeywords, applicabilityEvidence: applicability(candidate), retrievalCount: Number(count.count) + 1,
          citation: this.citation(candidate),
        })
        if (hits.length >= (limit as number)) break
      }
      return this.appendRetrieval({ ...input, id: randomUUID(), at, status: hits.length ? 'hit' : 'no-hit', text: body, hits })
    })
  }
  private appendRetrieval(log: RetrievalLog): RetrievalLog {
    this.db.prepare('INSERT INTO retrieval_logs(id,task_id,round,scope,body) VALUES(?,?,?,?,?)')
      .run(log.id, log.taskId, log.round, log.scope, JSON.stringify(log))
    for (const hit of log.hits) this.db.prepare('INSERT INTO retrieval_hits VALUES(?,?)').run(log.id, hit.candidate.id)
    return log
  }
  retrievalLogs(value: RetrievalContext): RetrievalLog[] {
    const input = context(value)
    return this.db.prepare('SELECT body FROM retrieval_logs WHERE task_id=? AND round=? AND scope=? ORDER BY seq')
      .all(input.taskId, input.round, input.scope).map(row => {
        const log = JSON.parse(String(row.body)) as RetrievalLog
        for (const hit of log.hits) {
          const candidate = this.get(hit.citation.candidateId)
          if (JSON.stringify(hit.citation) !== JSON.stringify(this.citation(candidate))) throw new Error('知识引用正文或审批合同损坏')
          freeze(hit.citation)
        }
        return log
      })
  }
  retrievalState(value: RetrievalContext): RetrievalLog | (RetrievalContext & { status: 'not-searched' }) {
    const input = context(value)
    return this.retrievalLogs(input).at(-1) ?? { ...input, status: 'not-searched' }
  }
  recurrence(scope: string, defectFingerprint: string): RecurrenceMetrics {
    id(scope, '作用域')
    id(defectFingerprint, '缺陷')
    const evidence = this.db.prepare('SELECT * FROM negative_evidence WHERE scope=? AND defect=? ORDER BY seq')
      .all(scope, defectFingerprint).map(row => this.negative(row))
    return { scope, defectFingerprint, occurrences: evidence.length, recurrences: Math.max(0, evidence.length - 1),
      taskCount: new Set(evidence.map(item => item.taskId)).size, evidence }
  }
  close() {
    if (this.closed) return
    this.db.close()
    this.closed = true
  }
}

function originSource(origin: KnowledgeNegative): KnowledgeSource {
  return { taskId: origin.taskId, round: origin.round, negativeFingerprint: origin.negativeFingerprint }
}

function applicability(input: CandidateInput): ApplicabilityEvidence[] {
  return input.keywords.map(keyword => {
    if (keyword !== keyword.trim()) throw new Error('适用关键词不能包含首尾空白')
    for (const field of ['scenario', 'conditions'] as const) {
      const matches = matchKeywords(input[field], [keyword])
      if (matches) return { ...matches[0]!, field }
    }
    throw new Error('适用关键词缺少场景或适用条件依据')
  })
}

/** 大小写不敏感的字面匹配，不采用相似度自动认可。索引始终对应原文 UTF-16 位置。 */
function matchKeywords(body: string, keywords: string[]): KeywordEvidence[] | null {
  const matches: KeywordEvidence[] = []
  for (const keyword of keywords) {
    const escaped = keyword.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const match = new RegExp(escaped, 'iu').exec(body)
    if (!match) return null
    matches.push({ keyword, start: match.index, end: match.index + match[0].length, text: match[0] })
  }
  return matches
}
