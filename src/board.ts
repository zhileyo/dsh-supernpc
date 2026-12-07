import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import type { Task } from './domain.ts'
import type { Event } from './store.ts'
import { projectTask } from './view.ts'
import { buildMetrics } from './metrics.ts'
import type { MetricTask, MetricWindow } from './metrics.ts'

export interface BoardPageOptions { cursor?: string; limit?: number }
export interface BoardPage<T> { items: T[]; hasMore: boolean; nextCursor: string | null }
export interface BoardTaskSummary {
  id: string; sessionId: string; revision: number; title: string
  status: 'queued' | 'running' | 'stopped' | 'delivered' | 'canceled'
  tier: string; role: string; origin: string; cwd: string; sourceCwd: string
  createdAt: string; updatedAt: string; at: string; updated: string
  deliveryVersion: string; archived: boolean; rejected: number
  budget: { calls: number; totalCalls: number; commandCalls: number; steps: number; maxCalls: number; maxSteps: number; tokens: string; maxTokens: string }
}
export interface BoardEventSummary {
  seq: number; id: string; taskId: string; at: string; kind: string; revision: number
}
export interface BoardSummaryPage extends BoardPage<BoardTaskSummary> { eventCursor: string }
export interface BoardChangePage extends BoardPage<BoardEventSummary> { cursor: string }
export type BoardDetail = ReturnType<typeof projectTask> & {
  revision: number; sessionId: string
  auditPage: { hasMore: boolean; nextCursor: string | null }
}
export interface BoardOptions {
  tokenSnapshot?: (taskId: string) => import('./token-budget.ts').TokenSnapshot
  /** 不传则游标仅在本实例生命周期有效；跨重启复用时须由宿主持有稳定私钥。 */
  cursorSecret?: string | Uint8Array
  limits?: { maxCalls: number; maxSteps: number }
}

type CursorKind = 'tasks' | 'events' | 'audit'
interface Cursor {
  v: 1; kind: CursorKind; sessionId: string; taskId: string
  after: number; upper?: number; eventSeq?: number
}
type SummaryRow = Omit<BoardTaskSummary, 'budget' | 'archived' | 'at' | 'updated'> & {
  rowid: number; archived: number; calls: number; totalCalls: number; commandCalls: number; steps: number; maxCalls: number | null; maxSteps: number | null
}
interface AuditRow { seq: number; body: string }

/** 只读 SQL 看板：摘要不加载 Task；seq 游标供宿主轮询，不代表宿主事件推送。 */
export class BoardStore {
  private db: DatabaseSync
  private ownsConnection: boolean
  private secret: Buffer
  private limits: { maxCalls: number; maxSteps: number }
  private closed = false
  private tokenSnapshot?: BoardOptions['tokenSnapshot']

  constructor(source: DatabaseSync | string, options: BoardOptions = {}) {
    this.tokenSnapshot = options.tokenSnapshot
    this.secret = options.cursorSecret === undefined ? randomBytes(32) : Buffer.from(options.cursorSecret)
    if (this.secret.length < 32) throw new Error('游标签名密钥至少需要 32 字节')
    this.limits = { ...(options.limits ?? { maxCalls: 16, maxSteps: 80 }) }
    this.ownsConnection = typeof source === 'string'
    this.db = typeof source === 'string' ? new DatabaseSync(join(source, 'state.sqlite'), { readOnly: true }) : source
    try {
      const schema = this.db.prepare('PRAGMA user_version').get() as { user_version: number }
      if (schema.user_version !== 3) throw new Error('台账格式不受支持')
    } catch (error) {
      if (this.ownsConnection) this.db.close()
      throw error
    }
  }

  list(sessionId: string, options: BoardPageOptions = {}): BoardSummaryPage {
    this.session(sessionId)
    const limit = this.pageSize(options.limit, 50)
    const previous = this.decode(options.cursor, 'tasks', sessionId)
    return this.snapshot(() => {
      const upper = previous?.upper ?? this.highWater('tasks')
      // 同一读事务内捕获事件高水位和摘要，避免快照之后的更新落在检查点之前。
      const eventSeq = previous?.eventSeq ?? this.highWater('events')
      const after = previous?.after ?? 0
      const rows = this.db.prepare(`
        SELECT t.rowid AS rowid, t.id AS id, t.revision AS revision,
          json_extract(t.body, '$.sessionId') AS sessionId,
          substr(json_extract(t.body, '$.text'), 1, 56) AS title,
          CASE json_extract(t.body, '$.status') WHEN 'cancelled' THEN 'canceled'
            ELSE json_extract(t.body, '$.status') END AS status,
          CASE json_extract(t.body, '$.plan.kind') WHEN 'answer' THEN '直答'
            ELSE coalesce(json_extract(t.body, '$.grade'), '待判级') END AS tier,
          coalesce(json_extract(t.body, '$.preferredRole'), '中书令') AS role,
          CASE WHEN substr(t.source, 1, 8) = 'mention:' THEN '@npc / 角色'
            WHEN substr(t.source, 1, 6) = 'board:' THEN '看板下旨' ELSE '/npc' END AS origin,
          coalesce(json_extract(t.body, '$.workspace.cwd'), json_extract(t.body, '$.cwd'), '无需工作目录') AS cwd,
          coalesce(json_extract(t.body, '$.cwd'), '') AS sourceCwd,
          json_extract(t.body, '$.createdAt') AS createdAt,
          coalesce((SELECT json_extract(e.body, '$.at') FROM events e
            WHERE e.task_id = t.id ORDER BY e.seq DESC LIMIT 1),
            json_extract(t.body, '$.createdAt')) AS updatedAt,
          coalesce(json_extract(t.body, '$.delivery.version'), '') AS deliveryVersion,
          json_extract(t.body, '$.archived') AS archived,
          json_extract(t.body, '$.rejections') AS rejected,
          (json_extract(t.body, '$.calls') - coalesce(json_extract(t.body, '$.commandCalls'), 0)) AS calls,
          json_extract(t.body, '$.calls') AS totalCalls,
          coalesce(json_extract(t.body, '$.commandCalls'), 0) AS commandCalls,
          json_extract(t.body, '$.steps') AS steps,
          json_extract(t.body, '$.limits.maxCalls') AS maxCalls, json_extract(t.body, '$.limits.maxSteps') AS maxSteps
        FROM tasks t
        WHERE json_extract(t.body, '$.sessionId') = ? AND t.rowid <= ?
          AND (? = 0 OR t.rowid < ?)
        ORDER BY t.rowid DESC LIMIT ?
      `).all(sessionId, upper, after, after, limit + 1) as SummaryRow[]
      const hasMore = rows.length > limit
      const page = rows.slice(0, limit)
      const items = page.map(row => {
        const { rowid: _rowid, calls, totalCalls, commandCalls, steps, archived, maxCalls, maxSteps, ...fields } = row
        const tokens = this.tokenSnapshot?.(fields.id)
        return { ...fields, title: fields.title.slice(0, 56), archived: Boolean(archived),
          at: fields.createdAt, updated: fields.updatedAt,
          budget: { calls, totalCalls, commandCalls, steps, maxCalls: maxCalls ?? this.limits.maxCalls, maxSteps: maxSteps ?? this.limits.maxSteps,
            tokens: tokens ? tokens.unknown || tokens.pending ? `${tokens.used}（另有待核/预留）` : String(tokens.used) : '未提供',
            maxTokens: tokens?.limit === undefined ? '未配置硬限' : String(tokens.limit) } }
      })
      return {
        items, hasMore,
        nextCursor: hasMore ? this.encode({ v: 1, kind: 'tasks', sessionId, taskId: '',
          after: page.at(-1)!.rowid, upper, eventSeq }) : null,
        eventCursor: this.encode({ v: 1, kind: 'events', sessionId, taskId: '', after: eventSeq }),
      }
    })
  }

  /** 显式成效查询覆盖完整来源批次，摘要分页与归档不改变统计分母。 */
  metrics(sessionId: string, options: Omit<MetricWindow, 'sessionId'> = {}) {
    this.session(sessionId)
    return this.snapshot(() => {
      const rows = this.db.prepare(`
        SELECT id, body FROM tasks WHERE json_extract(body, '$.sessionId') = ? ORDER BY rowid
      `).all(sessionId) as { id: string; body: string }[]
      const audit = this.db.prepare(`
        SELECT e.body FROM events e JOIN tasks t ON t.id = e.task_id
        WHERE json_extract(t.body, '$.sessionId') = ? ORDER BY e.seq
      `).all(sessionId) as { body: string }[]
      const events = new Map<string, Event[]>()
      for (const row of audit) {
        const event = JSON.parse(row.body) as Event
        const group = events.get(event.taskId) ?? []
        group.push(event)
        events.set(event.taskId, group)
      }
      return buildMetrics(rows.map(row => {
        const task = JSON.parse(row.body) as MetricTask
        if (task.id !== row.id || task.sessionId !== sessionId) throw new Error('成效台账归属或内容损坏')
        return { task, events: events.get(task.id) ?? [] }
      }), { sessionId, ...options })
    })
  }

  /** 首次无游标时从 seq=0 读；后续使用 list.eventCursor 或上轮 changes.cursor。 */
  changes(sessionId: string, options: BoardPageOptions = {}): BoardChangePage {
    this.session(sessionId)
    const limit = this.pageSize(options.limit, 100)
    const previous = this.decode(options.cursor, 'events', sessionId)
    return this.snapshot(() => {
      const after = previous?.after ?? 0
      const upper = previous?.upper ?? this.highWater('events')
      const rows = this.db.prepare(`
        SELECT e.seq AS seq, e.id AS id, e.task_id AS taskId,
          json_extract(e.body, '$.at') AS at, json_extract(e.body, '$.kind') AS kind,
          json_extract(e.body, '$.revision') AS revision
        FROM events e JOIN tasks t ON t.id = e.task_id
        WHERE json_extract(t.body, '$.sessionId') = ? AND e.seq > ? AND e.seq <= ?
        ORDER BY e.seq ASC LIMIT ?
      `).all(sessionId, after, upper, limit + 1) as unknown as BoardEventSummary[]
      const hasMore = rows.length > limit
      const items = rows.slice(0, limit)
      const cursor = this.encode({ v: 1, kind: 'events', sessionId, taskId: '',
        after: hasMore ? items.at(-1)!.seq : upper, ...(hasMore ? { upper } : {}) })
      return { items, hasMore, nextCursor: hasMore ? cursor : null, cursor }
    })
  }

  /** 审计正文只在详情/审计请求中读取；倒序页固定高水位，不夹入后续写入。 */
  audit(sessionId: string, taskId: string, options: BoardPageOptions = {}): BoardPage<Event> {
    this.session(sessionId)
    const limit = this.pageSize(options.limit, 100)
    const previous = this.decode(options.cursor, 'audit', sessionId, taskId)
    return this.snapshot(() => {
      this.assertOwned(sessionId, taskId)
      const upper = previous?.upper ?? this.highWater('events')
      const after = previous?.after ?? 0
      const rows = this.db.prepare(`
        SELECT e.seq AS seq, e.body AS body FROM events e JOIN tasks t ON t.id = e.task_id
        WHERE e.task_id = ? AND json_extract(t.body, '$.sessionId') = ? AND e.seq <= ?
          AND (? = 0 OR e.seq < ?)
        ORDER BY e.seq DESC LIMIT ?
      `).all(taskId, sessionId, upper, after, after, limit + 1) as unknown as AuditRow[]
      const hasMore = rows.length > limit
      const page = rows.slice(0, limit)
      const items = page.map(row => {
        const event = JSON.parse(row.body) as Event
        if (event.taskId !== taskId) throw new Error('审计台账内容损坏')
        return event
      })
      return { items, hasMore,
        nextCursor: hasMore ? this.encode({ v: 1, kind: 'audit', sessionId, taskId,
          after: page.at(-1)!.seq, upper }) : null }
    })
  }

  /** 精确 id + 会话权限查询正文；投影中的 audit/raw.events 仅首屏，续页见 auditPage。 */
  detail(sessionId: string, taskId: string): BoardDetail {
    this.session(sessionId)
    return this.snapshot(() => {
      const row = this.db.prepare(`
        SELECT t.body AS body, t.revision AS revision FROM tasks t
        WHERE t.id = ? AND json_extract(t.body, '$.sessionId') = ?
      `).get(taskId, sessionId) as { body: string; revision: number } | undefined
      if (!row) throw new Error('旨意不存在或不归当前会话')
      const task = JSON.parse(row.body) as Task
      if (task.id !== taskId || task.sessionId !== sessionId || task.revision !== row.revision
        || !Array.isArray(task.attempts) || !Array.isArray(task.artifacts)) throw new Error('台账内容损坏')
      if (!Array.isArray(task.proposals)) task.proposals = []
      if (!Array.isArray(task.negative)) task.negative = []
      const audit = this.audit(sessionId, taskId)
      return { ...projectTask(task, audit.items.toReversed(), this.limits, this.tokenSnapshot?.(task.id)),
        sessionId, revision: row.revision,
        auditPage: { hasMore: audit.hasMore, nextCursor: audit.nextCursor } }
    })
  }

  close() {
    if (this.closed) return
    if (this.ownsConnection) this.db.close()
    this.closed = true
  }

  private session(sessionId: string) {
    if (this.closed) throw new Error('看板连接已关闭')
    if (typeof sessionId !== 'string' || !sessionId.trim()) throw new Error('会话标识缺失')
  }

  private assertOwned(sessionId: string, taskId: string) {
    const row = this.db.prepare(`
      SELECT t.id AS id FROM tasks t WHERE t.id = ? AND json_extract(t.body, '$.sessionId') = ?
    `).get(taskId, sessionId)
    if (!row) throw new Error('旨意不存在或不归当前会话')
  }

  private pageSize(limit: number | undefined, fallback: number) {
    const size = limit === undefined ? fallback : limit
    if (!Number.isSafeInteger(size) || size < 1 || size > 100) throw new Error('页大小必须是 1 至 100 的整数')
    return size
  }

  private highWater(table: 'tasks' | 'events') {
    const sql = table === 'tasks' ? 'SELECT coalesce(max(rowid), 0) AS value FROM tasks'
      : 'SELECT coalesce(max(seq), 0) AS value FROM events'
    const row = this.db.prepare(sql).get() as { value: number }
    if (!Number.isSafeInteger(row.value) || row.value < 0) throw new Error('台账游标超出安全整数范围')
    return row.value
  }

  private snapshot<T>(read: () => T): T {
    if (this.db.isTransaction) return read()
    this.db.exec('BEGIN')
    try {
      const result = read()
      this.db.exec('COMMIT')
      return result
    } catch (error) { this.db.exec('ROLLBACK'); throw error }
  }

  private encode(cursor: Cursor) {
    const payload = Buffer.from(JSON.stringify(cursor)).toString('base64url')
    return `${payload}.${createHmac('sha256', this.secret).update(payload).digest('base64url')}`
  }

  private decode(value: string | undefined, kind: CursorKind, sessionId: string, taskId = ''): Cursor | undefined {
    if (value === undefined) return undefined
    try {
      if (typeof value !== 'string' || value.length > 8192 || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/.test(value)) {
        throw new Error()
      }
      const [payload, signature] = value.split('.') as [string, string]
      const expected = createHmac('sha256', this.secret).update(payload).digest()
      const supplied = Buffer.from(signature, 'base64url')
      if (supplied.toString('base64url') !== signature || supplied.length !== expected.length
        || !timingSafeEqual(supplied, expected)) throw new Error()
      const cursor = JSON.parse(Buffer.from(payload, 'base64url').toString()) as Cursor
      const integer = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0
      if (!cursor || cursor.v !== 1 || cursor.kind !== kind || cursor.sessionId !== sessionId
        || cursor.taskId !== taskId || !integer(cursor.after)) throw new Error()
      if (cursor.upper !== undefined && (!integer(cursor.upper) || cursor.after > cursor.upper)) throw new Error()
      if (kind !== 'events' && cursor.upper === undefined) throw new Error()
      if (kind === 'tasks' && !integer(cursor.eventSeq)) throw new Error()
      return cursor
    } catch { throw new Error('游标无效或不归当前会话，请重新读取首页') }
  }
}
