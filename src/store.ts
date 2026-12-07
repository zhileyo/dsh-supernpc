import { DatabaseSync } from 'node:sqlite'
import { mkdirSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID, createHash } from 'node:crypto'
import type { Intake, Task } from './domain.ts'
import { parsePlan, parseRequestedGrade } from './domain.ts'
import { emptyCourt, type CourtState, type CourtSession } from './court.ts'
import { mergeMorning, type MorningData } from './morning.ts'
import { validateAttachmentEvidence } from './attachments.ts'
import { TokenLedger } from './token-budget.ts'
import { officialRole, parseRoleFields, savedRoleFields, type RoleConfig } from './role-config.ts'

export interface Event { id: string; taskId: string; at: string; kind: string; revision: number; detail: string }

/** SQLite 原子提交任务投影与审计；旧格式目录保持不变。 */
export class Store {
  readonly directory: string
  readonly tokens: TokenLedger
  private db: DatabaseSync
  private owner = randomUUID()
  private closed = false
  constructor(dir: string) {
    mkdirSync(dir, { recursive: true })
    this.directory = realpathSync(dir)
    this.db = new DatabaseSync(join(dir, 'state.sqlite'))
    try {
      this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;')
      const schema = this.db.prepare('PRAGMA user_version').get() as { user_version: number }
      if (![0, 3].includes(schema.user_version)) throw new Error('台账格式不受支持')
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS tasks(id TEXT PRIMARY KEY, source TEXT UNIQUE NOT NULL, revision INTEGER NOT NULL, body TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS events(seq INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, task_id TEXT NOT NULL, body TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS runtime_owner(id INTEGER PRIMARY KEY CHECK(id=1), pid INTEGER NOT NULL, token TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS court_state(id INTEGER PRIMARY KEY CHECK(id=1), body TEXT NOT NULL, updated_at INTEGER NOT NULL, revision INTEGER NOT NULL DEFAULT 0);
        CREATE TABLE IF NOT EXISTS morning_cache(id INTEGER PRIMARY KEY CHECK(id=1), body TEXT NOT NULL, fetched_at INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS role_config(session_id TEXT NOT NULL, role_id TEXT NOT NULL, revision INTEGER NOT NULL, body TEXT, PRIMARY KEY(session_id,role_id));
        PRAGMA user_version=3;
      `)
      this.tokens = new TokenLedger(this.db)
      const courtColumns = this.db.prepare('PRAGMA table_info(court_state)').all() as { name: string }[]
      if (!courtColumns.some(column => column.name === 'revision')) {
        this.db.exec('ALTER TABLE court_state ADD COLUMN revision INTEGER NOT NULL DEFAULT 0')
      }
      const integrity = this.db.prepare('PRAGMA quick_check').get() as Record<string, string>
      if (Object.values(integrity)[0] !== 'ok') throw new Error('台账完整性检查失败')
      this.list()
      this.db.exec('BEGIN IMMEDIATE')
      try {
        const owner = this.db.prepare('SELECT pid FROM runtime_owner WHERE id=1').get() as { pid: number } | undefined
        if (owner) {
          let alive = true
          try { process.kill(owner.pid, 0) }
          catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') alive = false; else throw error }
          if (alive) throw new Error('另一宿主已接管该台账，拒绝并行启动')
        }
        this.db.prepare('INSERT OR REPLACE INTO runtime_owner VALUES(1,?,?)').run(process.pid, this.owner)
        this.db.exec('COMMIT')
      } catch (error) { this.db.exec('ROLLBACK'); throw error }
    } catch (error) { this.db.close(); throw error }
  }
  intake(input: Intake): Task {
    if (!input.source.trim() || !input.text.trim() || !input.sessionId.trim()) throw new Error('旨意、会话或来源标识缺失')
    parseRequestedGrade(input.requestedGrade)
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const existing = this.db.prepare('SELECT id FROM tasks WHERE source=?').get(input.source) as { id: string } | undefined
      if (existing) { const task = this.get(existing.id); this.db.exec('COMMIT'); return task }
      const fingerprint = createHash('sha256').update(JSON.stringify([input.sessionId, input.cwd ?? '',
        input.text.trim().replace(/\s+/g, ' ')])).digest('hex')
      const parent = input.relatedTaskId ? this.get(input.relatedTaskId) : this.list().find(t =>
        t.sessionId === input.sessionId && t.cwd === input.cwd && t.lineage?.fingerprint === fingerprint
        && ['stopped', 'cancelled'].includes(t.status))
      if (parent && (parent.sessionId !== input.sessionId || parent.cwd !== input.cwd)) throw new Error('关联旨意必须属于同一来源会话及项目')
      const task: Task = {
        ...input, text: input.text.trim(), id: randomUUID(), revision: 0, createdAt: new Date().toISOString(),
        status: 'queued', archived: false, round: 1, calls: 0, steps: 0, rejections: 0,
        attempts: [], artifacts: [], checks: [], reviews: [], proposals: [], negative: [],
        lineage: { rootId: parent?.lineage?.rootId ?? parent?.id ?? '', parentId: parent?.id, fingerprint },
        ...(parent?.limits ? { limits: { ...parent.limits } } : {}),
      }
      if (input.attachments !== undefined) task.attachments = validateAttachmentEvidence(input.attachments)
      if (input.plan) task.plan = parsePlan(input.plan, { original: task.text })
      task.lineage!.rootId ||= task.id
      this.db.prepare('INSERT INTO tasks VALUES(?,?,?,?)').run(task.id, task.source, task.revision, JSON.stringify(task))
      this.appendEvent(task, 'received', '原始旨意已持久保存')
      this.db.exec('COMMIT')
      return task
    } catch (e) { this.db.exec('ROLLBACK'); throw e }
  }
  get(id: string): Task {
    const row = this.db.prepare('SELECT body FROM tasks WHERE id=?').get(id) as { body: string } | undefined
    if (!row) throw new Error('旨意不存在')
    const task = JSON.parse(row.body) as Task
    if (task.id !== id || !Array.isArray(task.attempts) || !Array.isArray(task.artifacts)) throw new Error('台账内容损坏')
    if (task.attachments !== undefined) task.attachments = validateAttachmentEvidence(task.attachments)
    parseRequestedGrade(task.requestedGrade)
    if (!Array.isArray(task.proposals)) task.proposals = []
    if (!Array.isArray(task.negative)) task.negative = []
    return task
  }
  list(): Task[] {
    return (this.db.prepare('SELECT id FROM tasks ORDER BY rowid DESC').all() as { id: string }[]).map(r => this.get(r.id))
  }
  /** 关联旨意累计额度在同一台账中核对；新来源不能抹去前单消耗。 */
  usage(id: string) {
    const task = this.get(id), rootId = task.lineage?.rootId ?? task.id
    const related = this.list().filter(t => (t.lineage?.rootId ?? t.id) === rootId)
    const commandCalls = related.reduce((sum, t) => sum + (t.commandCalls ?? 0), 0)
    return { rootId, taskIds: related.map(t => t.id),
      calls: related.reduce((sum, t) => sum + t.calls, 0),
      ...(commandCalls ? { commandCalls } : {}),
      steps: related.reduce((sum, t) => sum + t.steps, 0),
      rejections: related.reduce((sum, t) => sum + t.rejections, 0) }
  }
  save(task: Task, kind: string, detail = ''): Task {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const current = this.get(task.id)
      if (current.requestedGrade !== task.requestedGrade) throw new Error('品级只能在下旨时自定义，受理后不得修改')
      if (JSON.stringify(current.lineage) !== JSON.stringify(task.lineage)) throw new Error('关联 lineage 不得修改或清洗累计预算')
      const commands = task.commandCalls ?? 0, oldCommands = current.commandCalls ?? 0
      if (!Number.isSafeInteger(commands) || commands < oldCommands || commands > task.calls
        || commands - oldCommands > task.calls - current.calls) throw new Error('命令计量不能重分类历史调用或清零')
      const next = { ...task, revision: task.revision + 1 }
      if (task.attachments !== undefined) next.attachments = validateAttachmentEvidence(task.attachments)
      const result = this.db.prepare('UPDATE tasks SET body=?,revision=? WHERE id=? AND revision=?')
        .run(JSON.stringify(next), next.revision, task.id, task.revision)
      if (result.changes !== 1) throw new Error('台账版本冲突，拒绝旧快照覆盖')
      this.appendEvent(next, kind, detail)
      this.db.exec('COMMIT')
      return next
    } catch (e) { this.db.exec('ROLLBACK'); throw e }
  }
  private appendEvent(task: Task, kind: string, detail: string) {
    const event: Event = { id: randomUUID(), taskId: task.id, at: new Date().toISOString(), kind, revision: task.revision, detail }
    this.db.prepare('INSERT INTO events(id,task_id,body) VALUES(?,?,?)').run(event.id, task.id, JSON.stringify(event))
  }
  events(id: string): Event[] {
    return (this.db.prepare('SELECT body FROM events WHERE task_id=? ORDER BY seq').all(id) as { body: string }[]).map(r => JSON.parse(r.body))
  }
  export(id: string) { return { format: 'onenpc.v3', task: this.get(id), events: this.events(id),
    tokenUsage: this.tokens.snapshot(id), tokenRequests: this.tokens.requests(id) } }
  /** 朝议按来源会话归属，整份台账采用乐观版本保护；损坏不能静默覆盖。 */
  courtRead(): CourtState {
    const row = this.db.prepare('SELECT body,revision FROM court_state WHERE id=1').get() as { body: string; revision: number } | undefined
    if (!row) return { ...emptyCourt(), revision: 0 }
    const parsed = JSON.parse(row.body) as CourtState
    if (!parsed || !Array.isArray(parsed.sessions) || !Number.isSafeInteger(parsed.seq) || parsed.seq < 0) throw new Error('朝议台账内容损坏，须核对后恢复')
    return { ...parsed, revision: row.revision }
  }
  courtWrite(state: CourtState) {
    const revision = state.revision ?? 0
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db.prepare('INSERT OR IGNORE INTO court_state(id,body,updated_at,revision) VALUES(1,?,0,0)').run(JSON.stringify(emptyCourt()))
      const result = this.db.prepare('UPDATE court_state SET body=?,updated_at=?,revision=? WHERE id=1 AND revision=?')
        .run(JSON.stringify({ ...state, revision: revision + 1 }), Date.now(), revision + 1, revision)
      if (result.changes !== 1) throw new Error('朝议台账版本冲突，请刷新后重试')
      this.db.exec('COMMIT')
      state.revision = revision + 1
    } catch (error) { this.db.exec('ROLLBACK'); throw error }
  }
  /** 只合并本场变化，其他来源会话在模型等待期间保存的更新保持不动。 */
  courtSaveSession(session: CourtSession, before: CourtSession) {
    const latest = this.courtRead()
    const current = latest.sessions.find(s => s.id === session.id)
    if (!current || current.sessionId !== session.sessionId || JSON.stringify(current) !== JSON.stringify(before)) {
      throw new Error('朝议场次版本冲突，请刷新后重试')
    }
    this.courtWrite({ ...latest, sessions: latest.sessions.map(s => s.id === session.id ? session : s) })
  }
  morningRead(): MorningData | null {
    const row = this.db.prepare('SELECT body FROM morning_cache WHERE id=1').get() as { body: string } | undefined
    if (!row) return null
    try { return JSON.parse(row.body) as MorningData } catch { return null }
  }
  roleRead(sessionId: string, roleId: string): RoleConfig {
    if (!sessionId.trim()) throw new Error('角色配置缺少来源会话')
    const official = officialRole(roleId)
    const row = this.db.prepare('SELECT body,revision FROM role_config WHERE session_id=? AND role_id=?')
      .get(sessionId, roleId) as { body: string | null; revision: number } | undefined
    return { ...official, ...(row?.body ? savedRoleFields(roleId, JSON.parse(row.body)) : {}),
      revision: row?.revision ?? 0, customized: !!row?.body }
  }
  roleWrite(sessionId: string, roleId: string, fields: unknown, expectedRevision: number): RoleConfig {
    this.roleRead(sessionId, roleId)
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) throw new Error('角色配置版本无效')
    const body = fields === null ? null : JSON.stringify(parseRoleFields(fields, officialRole(roleId).prompt))
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db.prepare('INSERT OR IGNORE INTO role_config VALUES(?,?,0,NULL)').run(sessionId, roleId)
      const result = this.db.prepare('UPDATE role_config SET body=?,revision=revision+1 WHERE session_id=? AND role_id=? AND revision=?')
        .run(body, sessionId, roleId, expectedRevision)
      if (result.changes !== 1) throw new Error('角色配置版本冲突，请重新打开后再保存')
      this.db.exec('COMMIT')
    } catch (error) { this.db.exec('ROLLBACK'); throw error }
    return this.roleRead(sessionId, roleId)
  }
  morningWrite(data: MorningData) {
    this.db.prepare('INSERT OR REPLACE INTO morning_cache(id,body,fetched_at) VALUES(1,?,?)').run(JSON.stringify(mergeMorning(this.morningRead(), data)), Date.now())
  }
  close() {
    if (this.closed) return
    this.db.prepare('DELETE FROM runtime_owner WHERE id=1 AND token=?').run(this.owner)
    this.db.close()
    this.closed = true
  }
}
