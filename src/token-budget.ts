import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { GenerateOptions, StreamChunk, TokenUsage } from '@deepseek-ai/dsh-llm'
import type { Task } from './domain.ts'

export interface TokenRequestIdentity {
  taskId: string
  attemptId: string
  childId: string
  executionRootId: string
}
export interface RequestTokenBound {
  /** Inclusive bound for ALL input, including caches, tools, images and adapter projection. */
  inputTokens: number
  /** Provider-enforced inclusive bound including reasoning output. */
  maxOutputTokens: number
}
export interface TokenBudgetOptions {
  hardLimit?: number
  limitForTask?: (taskId: string) => number | undefined
  boundRequest?: {
    trust: 'host-trusted'
    provenance: string
    /** Administrator must bind this to the exact adapter generation/route and its wire projection. */
    bound: (request: GenerateOptions, identity: Readonly<TokenRequestIdentity>) => RequestTokenBound | Promise<RequestTokenBound>
  }
  usage?: {
    trust: 'host-trusted'
    provenance: string
    accepts: (request: GenerateOptions) => boolean
  }
}
export interface TokenRequest extends TokenRequestIdentity {
  id: string
  rootId: string
  ordinal: number
  requestHash: string
  reserved: number
  bound?: number
  boundProvenance: string
  state: 'reserved' | 'settled' | 'unknown'
  usage?: TokenUsage
  totalTokens?: number
  usageProvenance?: string
  diagnostic?: string
}
export interface TokenSnapshot {
  rootId: string
  limit?: number
  used: number
  reserved: number
  unknown: number
  pending: number
}
export type TokenFailureCode = 'token-budget-exhausted' | 'token-budget-unbounded' | 'token-usage-unknown' | 'token-budget-conflict'
export class TokenBudgetError extends Error {
  readonly tokenCode: TokenFailureCode
  readonly code: 'budget-exhausted' | 'capability-unavailable' | 'execution-unknown' | 'authorization-required'
  constructor(tokenCode: TokenFailureCode, message: string, cause?: unknown) {
    super(message, { cause })
    this.name = 'TokenBudgetError'
    this.tokenCode = tokenCode
    this.code = tokenCode === 'token-budget-exhausted' ? 'budget-exhausted'
      : tokenCode === 'token-budget-unbounded' ? 'capability-unavailable'
      : tokenCode === 'token-budget-conflict' ? 'authorization-required' : 'execution-unknown'
  }
}
export function tokenBudgetFailure(error: unknown): TokenBudgetError | undefined {
  const visited = new Set<unknown>()
  while (error && typeof error === 'object' && !visited.has(error)) {
    if (error instanceof TokenBudgetError) return error
    visited.add(error)
    error = (error as { cause?: unknown }).cause
  }
  return undefined
}
function count(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new Error('非法 token 计量')
  return value
}
function sum(values: number[]) { return count(values.reduce((a, b) => a + b, 0)) }
function source(value: string) {
  if (typeof value !== 'string' || !value.trim()) throw new Error('缺少 token 可信来源')
  return value
}
export function normalizeTokenUsage(value: TokenUsage): TokenUsage & { totalTokens: number } {
  if (!value || typeof value !== 'object') throw new Error('缺少 token 计量')
  const inputTokens = count(value.inputTokens), outputTokens = count(value.outputTokens)
  const cacheReadTokens = value.cacheReadTokens === undefined ? undefined : count(value.cacheReadTokens)
  const cacheWriteTokens = value.cacheWriteTokens === undefined ? undefined : count(value.cacheWriteTokens)
  const reasoningTokens = value.reasoningTokens === undefined ? undefined : count(value.reasoningTokens)
  if (reasoningTokens !== undefined && reasoningTokens > outputTokens) throw new Error('矛盾 token 推理计量')
  const known = sum([inputTokens, outputTokens, cacheReadTokens ?? 0, cacheWriteTokens ?? 0])
  let totalTokens: number
  if (value.totalTokens !== undefined) {
    totalTokens = count(value.totalTokens)
    if (totalTokens < known || (cacheReadTokens !== undefined && cacheWriteTokens !== undefined && totalTokens !== known)) {
      throw new Error('矛盾 token 总计量')
    }
  } else {
    if (cacheReadTokens === undefined || cacheWriteTokens === undefined) throw new Error('token 缓存计量未知，不能假设为零')
    totalTokens = known
  }
  return { inputTokens, outputTokens, totalTokens,
    ...(cacheReadTokens === undefined ? {} : { cacheReadTokens }),
    ...(cacheWriteTokens === undefined ? {} : { cacheWriteTokens }),
    ...(reasoningTokens === undefined ? {} : { reasoningTokens }) }
}

/** Shares Store's SQLite connection: lineage lookup, reservation and audit commit atomically. */
export class TokenLedger {
  private db: DatabaseSync
  constructor(db: DatabaseSync) {
    this.db = db
    db.exec(`
      CREATE TABLE IF NOT EXISTS token_accounts(root_id TEXT PRIMARY KEY, hard_limit INTEGER);
      CREATE TABLE IF NOT EXISTS token_requests(
        id TEXT PRIMARY KEY, root_id TEXT NOT NULL, task_id TEXT NOT NULL,
        attempt_id TEXT NOT NULL, child_id TEXT NOT NULL, ordinal INTEGER NOT NULL, body TEXT NOT NULL,
        UNIQUE(task_id,attempt_id,child_id,ordinal));
      CREATE TABLE IF NOT EXISTS token_events(seq INTEGER PRIMARY KEY, request_id TEXT NOT NULL, body TEXT NOT NULL);
    `)
  }
  private atomic<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try { const result = fn(); this.db.exec('COMMIT'); return result }
    catch (error) { this.db.exec('ROLLBACK'); throw error }
  }
  private task(id: string): Task {
    const row = this.db.prepare('SELECT body FROM tasks WHERE id=?').get(id) as { body: string } | undefined
    if (!row) throw new Error('token 旨意不存在')
    return JSON.parse(row.body) as Task
  }
  private root(id: string) { const task = this.task(id); return task.lineage?.rootId ?? task.id }
  private account(rootId: string): number | undefined {
    const row = this.db.prepare('SELECT hard_limit FROM token_accounts WHERE root_id=?').get(rootId) as { hard_limit: number | null } | undefined
    return row?.hard_limit ?? undefined
  }
  private rows(rootId: string): TokenRequest[] {
    return (this.db.prepare('SELECT body FROM token_requests WHERE root_id=? ORDER BY rowid').all(rootId) as { body: string }[])
      .map(row => JSON.parse(row.body) as TokenRequest)
  }
  requests(taskId: string) { return this.rows(this.root(taskId)) }
  snapshot(taskId: string): TokenSnapshot {
    const rootId = this.root(taskId), rows = this.rows(rootId)
    return { rootId, limit: this.account(rootId),
      used: sum(rows.filter(r => r.state === 'settled').map(r => count(r.totalTokens))),
      reserved: sum(rows.filter(r => r.state !== 'settled').map(r => count(r.reserved))),
      unknown: rows.filter(r => r.state === 'unknown').length,
      pending: rows.filter(r => r.state === 'reserved').length }
  }
  private ceiling(rootId: string, limit?: number) {
    const previous = this.account(rootId)
    if (limit !== undefined) {
      count(limit)
      if (previous !== undefined && limit > previous) throw new TokenBudgetError('token-budget-conflict', '关联 token 预算不得自动提高')
    }
    const effective = limit ?? previous
    this.db.prepare('INSERT INTO token_accounts(root_id,hard_limit) VALUES(?,?) ON CONFLICT(root_id) DO UPDATE SET hard_limit=excluded.hard_limit')
      .run(rootId, effective ?? null)
    return effective
  }
  /** A leftover reservation is NOT proof of a zero-cost call or safe recovery. */
  assertReady(taskId: string, limit?: number): TokenSnapshot {
    return this.atomic(() => {
      const rootId = this.root(taskId)
      const effective = this.ceiling(rootId, limit)
      const snapshot = this.snapshot(taskId)
      if (effective !== undefined) {
        if (snapshot.unknown || snapshot.pending) throw new TokenBudgetError('token-usage-unknown', 'token 预留或计量未知，须可信对账，不得续办')
        if (snapshot.used >= effective) throw new TokenBudgetError('token-budget-exhausted', '累计 token 预算已用尽')
      }
      return snapshot
    })
  }
  assertComplete(identity: TokenRequestIdentity, limit?: number) {
    return this.atomic(() => {
      const effective = this.ceiling(this.root(identity.taskId), limit)
      const snapshot = this.snapshot(identity.taskId)
      if (effective !== undefined) {
        if (snapshot.unknown || snapshot.pending) throw new TokenBudgetError('token-usage-unknown', 'token 预留或计量未知，禁止成功结果')
        if (snapshot.used > effective) throw new TokenBudgetError('token-budget-exhausted', '累计 token 预算超限，禁止成功结果')
        const owned = this.requests(identity.taskId).filter(request => request.taskId === identity.taskId
          && request.attemptId === identity.attemptId && request.childId === identity.childId
          && request.executionRootId === identity.executionRootId)
        if (!owned.length || owned.some(request => request.state !== 'settled')) throw new TokenBudgetError('token-usage-unknown', '缺少本执行的可信 token 请求结算')
      }
      return snapshot
    })
  }
  reserve(identity: TokenRequestIdentity, requestHash: string, bound: number | undefined, limit: number | undefined, provenance: string): TokenRequest {
    return this.atomic(() => {
      for (const value of Object.values(identity)) source(value)
      source(requestHash)
      const task = this.task(identity.taskId), rootId = this.root(identity.taskId)
      if (identity.childId !== identity.attemptId || (task.rootId && task.rootId !== identity.executionRootId)) {
        throw new Error('token 请求执行归属不匹配')
      }
      const effective = this.ceiling(rootId, limit)
      const snapshot = this.snapshot(identity.taskId)
      if (bound !== undefined) count(bound)
      if (effective !== undefined) {
        if (bound === undefined) throw new TokenBudgetError('token-budget-unbounded', '硬 token 预算缺少可信请求上界')
        source(provenance)
        if (snapshot.unknown) throw new TokenBudgetError('token-usage-unknown', 'token 计量未知，禁止下一请求')
        if (sum([snapshot.used, snapshot.reserved, bound]) > effective || snapshot.used >= effective) throw new TokenBudgetError('token-budget-exhausted', '累计 token 预算不足，未发请求')
      }
      const row = this.db.prepare('SELECT MAX(ordinal) AS ordinal FROM token_requests WHERE task_id=? AND attempt_id=? AND child_id=?')
        .get(identity.taskId, identity.attemptId, identity.childId) as { ordinal: number | null }
      const request: TokenRequest = { ...identity, id: randomUUID(), rootId, ordinal: count((row.ordinal ?? 0) + 1),
        requestHash, reserved: bound ?? 0, bound, boundProvenance: provenance, state: 'reserved' }
      this.db.prepare('INSERT INTO token_requests VALUES(?,?,?,?,?,?,?)')
        .run(request.id, rootId, identity.taskId, identity.attemptId, identity.childId, request.ordinal, JSON.stringify(request))
      this.audit(request, 'reserved')
      return request
    })
  }
  private request(id: string): TokenRequest {
    const row = this.db.prepare('SELECT body FROM token_requests WHERE id=?').get(id) as { body: string } | undefined
    if (!row) throw new Error('token 请求不存在')
    return JSON.parse(row.body) as TokenRequest
  }
  private write(request: TokenRequest, kind: string) {
    this.db.prepare('UPDATE token_requests SET body=? WHERE id=?').run(JSON.stringify(request), request.id)
    this.audit(request, kind)
  }
  private audit(request: TokenRequest, kind: string) {
    this.db.prepare('INSERT INTO token_events(request_id,body) VALUES(?,?)')
      .run(request.id, JSON.stringify({ kind, at: new Date().toISOString(), request }))
  }
  unknown(id: string, diagnostic: string) {
    this.atomic(() => {
      const request = this.request(id)
      if (request.state !== 'settled') this.write({ ...request, state: 'unknown', diagnostic }, 'unknown')
    })
  }
  settle(id: string, raw: TokenUsage, provenance: string) {
    try {
      return this.atomic(() => {
        const request = this.request(id)
        const usage = normalizeTokenUsage(raw)
        source(provenance)
        if (request.state === 'unknown') throw new TokenBudgetError('token-usage-unknown', 'token 计量未知，不能猜测恢复结算')
        if (request.state === 'settled') {
          if (JSON.stringify(request.usage) !== JSON.stringify(usage) || request.usageProvenance !== provenance) throw new Error('重复 token 结算冲突')
          return request
        }
        if (request.bound !== undefined && usage.totalTokens > request.bound) throw new Error('token 实际计量超过可信请求上界')
        const settled = { ...request, state: 'settled' as const, usage, totalTokens: usage.totalTokens, usageProvenance: provenance }
        this.write(settled, 'settled')
        return settled
      })
    } catch (error) {
      // If storage is unavailable, the previously durable reserved row still fails closed.
      try { this.unknown(id, String(error)) } catch {}
      throw tokenBudgetFailure(error) ?? new TokenBudgetError('token-usage-unknown', `token 结算失败：${String(error)}`, error)
    }
  }
}

export function tokenLimit(options: TokenBudgetOptions, taskId: string) {
  return options.limitForTask?.(taskId) ?? options.hardLimit
}
export async function* budgetStream(ledger: TokenLedger, options: GenerateOptions, identity: TokenRequestIdentity,
  next: () => AsyncIterable<StreamChunk>, budget: TokenBudgetOptions, ownerSignal?: AbortSignal): AsyncIterable<StreamChunk> {
  const signal = options.signal && ownerSignal ? AbortSignal.any([options.signal, ownerSignal]) : options.signal ?? ownerSignal
  const limit = tokenLimit(budget, identity.taskId)
  const snapshot = ledger.assertReady(identity.taskId, limit)
  const hard = snapshot.limit !== undefined
  signal?.throwIfAborted()
  let bound: number | undefined
  let boundProvenance = ''
  try {
    if (budget.boundRequest?.trust === 'host-trusted') {
      boundProvenance = source(budget.boundRequest.provenance)
      const upper = await budget.boundRequest.bound(options, Object.freeze({ ...identity }))
      count(upper.inputTokens); count(upper.maxOutputTokens)
      if (options.maxTokens === undefined || count(options.maxTokens) > upper.maxOutputTokens) throw new Error('可信请求输出上界不覆盖实际 maxTokens')
      bound = sum([upper.inputTokens, upper.maxOutputTokens])
    } else if (hard) throw new Error('硬 token 预算缺少管理员可信 boundRequest 上界')
  } catch (error) { throw new TokenBudgetError('token-budget-unbounded', `可信 token 请求上界不可用：${String(error)}`, error) }
  signal?.throwIfAborted()
  const requestHash = createHash('sha256').update(JSON.stringify(options, (key, value) => key === 'signal' ? undefined : value)).digest('hex')
  const reservation = ledger.reserve(identity, requestHash, bound, limit, boundProvenance)
  let settled = false
  let usage: TokenUsage | undefined
  let finish: Extract<StreamChunk, { type: 'finish' }> | undefined
  try {
    for await (const chunk of next()) {
      signal?.throwIfAborted()
      if (finish) throw new Error('token 流在 finish 后仍有分片')
      if (chunk.type === 'usage') {
        const normalized = normalizeTokenUsage(chunk.usage)
        if (usage && JSON.stringify(usage) !== JSON.stringify(normalized)) throw new Error('token 流计量冲突')
        usage = normalized
      }
      if (chunk.type === 'finish') { finish = chunk; continue }
      yield chunk
    }
    signal?.throwIfAborted()
    if (!finish || finish.reason.kind === 'error' || finish.reason.kind === 'aborted') throw new Error('token 请求流未可信完成')
    if (!usage || budget.usage?.trust !== 'host-trusted' || !budget.usage.accepts(options)) throw new Error('缺少可信 token 实际计量')
    ledger.settle(reservation.id, usage, source(budget.usage.provenance))
    settled = true
    yield finish
  } catch (error) {
    if (hard) throw tokenBudgetFailure(error) ?? new TokenBudgetError('token-usage-unknown', `token 请求未结算：${String(error)}`, error)
    // Observational mode preserves the provider's finish without inventing usage.
    if (finish) yield finish
    else throw error
  } finally {
    if (!settled) {
      try { ledger.unknown(reservation.id, '请求中断、计量缺失或结算失败') } catch {}
    }
  }
}
