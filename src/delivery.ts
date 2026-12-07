import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { lstat, realpath, mkdtemp, rm, readdir, readFile } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { capture, canonicalWorkspace, contains } from './evidence.ts'
import { git, gitBase } from './workspace.ts'

export type DeliveryActionKind = 'commit' | 'deploy' | 'health' | 'rollback'
export interface DeliveryAction {
  kind: DeliveryActionKind
  target: string
  authorizationId: string
  required: boolean
}
export interface DeliveryAuthorization extends DeliveryAction {
  taskId: string
  artifactHash: string
}
export interface DeliveryRequest {
  taskId: string
  artifactHash: string
  actions: DeliveryAction[]
}
export interface DeliveryOutcome {
  key: string
  status: 'succeeded' | 'failed' | 'unknown'
  evidence: string
  externalId?: string
  /** 健康终态必须核对真实目标、成果摘要与已部署版本，不接受仅 HTTP 状态。 */
  health?: { target: string; artifactHash: string; deploymentId: string }
}
export interface DeliveryContext extends DeliveryAuthorization {
  key: string
  deployment?: DeliveryOutcome
  healthFailure?: DeliveryOutcome
}
/** 仅可信宿主实现。execute 必须使用 key 去重；reconcile 只查该 key，不重发动作。
 * options 兼容旧 adapter；协调器始终提供取消信号且自行约束等待，不推断外部终止。 */
export interface DeliveryAdapterOptions {
  signal: AbortSignal
  timeoutMs: number
}
export interface DeliveryRunOptions {
  signal?: AbortSignal
  timeoutMs?: number
}
export interface DeliveryAdapter {
  execute(context: Readonly<DeliveryContext>, options?: Readonly<DeliveryAdapterOptions>): Promise<DeliveryOutcome>
  reconcile(context: Readonly<DeliveryContext>, options?: Readonly<DeliveryAdapterOptions>): Promise<DeliveryOutcome>
}
export interface DeliveryConfig {
  authorizations?: readonly DeliveryAuthorization[]
  adapters?: Partial<Record<DeliveryActionKind, DeliveryAdapter>>
  /** 每次适配器调用的等待上限，默认 30 秒；超时不证明外部动作终止。 */
  timeoutMs?: number
  /** 宿主持有租约时核验任务版本、质量门与现场；失败不派发。 */
  beforeAction?: (context: Readonly<DeliveryContext>) => Promise<void>
}
export type DeliveryActionState = 'intent' | 'succeeded' | 'failed' | 'unknown' | 'unauthorized' | 'unavailable' | 'conflict' | 'skipped'
export interface DeliveryActionManifest extends DeliveryContext {
  state: DeliveryActionState
  outcome?: DeliveryOutcome
  reason?: string
}
export interface ExternalDeliveryManifest {
  taskId: string
  artifactHash: string
  fileDelivery: 'preserved'
  status: 'completed' | 'files-only' | 'stopped'
  actions: DeliveryActionManifest[]
}
export interface DeliveryEntry {
  context: DeliveryContext
  state: 'intent' | DeliveryOutcome['status']
  outcome?: DeliveryOutcome
}
export interface DeliveryRun {
  version: string
  request: DeliveryRequest
  manifest?: ExternalDeliveryManifest
}
export interface DeliveryReplica {
  key: string
  configuration: string
  state: 'reserved' | 'ready'
  cwd?: string
  base?: string | null
}

const kinds: DeliveryActionKind[] = ['commit', 'deploy', 'health', 'rollback']
const digest = (text: string) => createHash('sha256').update(text).digest('hex')
const message = (error: unknown) => error instanceof Error ? error.message : String(error)
const text = (value: unknown): value is string => typeof value === 'string' && !!value.trim() && !value.includes('\0')

function contract(value: DeliveryAuthorization): DeliveryAuthorization {
  if (!value || !text(value.taskId) || !/^[a-f0-9]{64}$/.test(value.artifactHash)
    || !kinds.includes(value.kind) || !text(value.target) || !text(value.authorizationId)
    || typeof value.required !== 'boolean') throw new Error('外部交付授权合同无效')
  return { taskId: value.taskId, artifactHash: value.artifactHash, kind: value.kind, target: value.target,
    authorizationId: value.authorizationId, required: value.required }
}
/** 不含 grant ID / required，换授权也不能把同一外部动作变成一次新执行。 */
export function deliveryActionKey(value: DeliveryAuthorization): string {
  const c = contract(value)
  return digest(JSON.stringify(['delivery-v1', c.taskId, c.artifactHash, c.kind, c.target]))
}
function outcome(value: DeliveryOutcome, key: string): DeliveryOutcome {
  if (!value || value.key !== key || !['succeeded', 'failed', 'unknown'].includes(value.status)
    || !text(value.evidence) || (value.externalId !== undefined && !text(value.externalId))) {
    throw new Error('adapter 结果缺少精确 key、状态或证据')
  }
  if (value.health !== undefined && (!value.health || !text(value.health.target)
    || !/^[a-f0-9]{64}$/.test(value.health.artifactHash) || !text(value.health.deploymentId))) {
    throw new Error('健康结果缺少实际目标、成果 hash 或部署版本')
  }
  return { key, status: value.status, evidence: value.evidence,
    ...(value.externalId === undefined ? {} : { externalId: value.externalId }),
    ...(value.health === undefined ? {} : { health: { target: value.health.target,
      artifactHash: value.health.artifactHash, deploymentId: value.health.deploymentId } }) }
}
function assertOutcome(c: DeliveryContext, result: DeliveryOutcome): void {
  if (c.kind === 'deploy' && result.status === 'succeeded' && !result.externalId) throw new Error('部署结果缺少外部版本身份')
  if (c.kind === 'health' && result.status !== 'unknown' && (!result.health || result.health.target !== c.target
    || result.health.artifactHash !== c.artifactHash || result.health.deploymentId !== c.deployment?.externalId)) {
    throw new Error('健康结果未绑定实际授权目标、成果 hash 与部署版本')
  }
}
function timeout(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > 86_400_000) throw new Error('交付 timeoutMs 必须为 1～86400000 的整数')
  return value
}
/** 只约束协调器等待；不合作的适配器可能仍在运行，因此未知动作只能精确对账。 */
async function waitForAdapter<T>(call: (options: Readonly<DeliveryAdapterOptions>) => Promise<T>, options: DeliveryRunOptions & { timeoutMs: number }): Promise<T> {
  const controller = new AbortController()
  let timer: NodeJS.Timeout | undefined
  let cancel: (() => void) | undefined
  try {
    return await new Promise<T>((resolve, reject) => {
      let settled = false
      const finish = (error: unknown, value?: T) => {
        if (settled) return
        settled = true
        if (error !== undefined) reject(error)
        else resolve(value as T)
      }
      const stop = (reason: string) => {
        // Settle before notifying the adapter: its synchronous abort listener may return a late success.
        const error = new Error(reason)
        finish(error)
        controller.abort(error)
      }
      cancel = () => stop('外部交付取消，动作终止未确认')
      options.signal?.addEventListener('abort', cancel, { once: true })
      timer = setTimeout(() => stop('外部交付 timeout，动作终止未确认'), options.timeoutMs)
      if (options.signal?.aborted) { cancel(); return }
      Promise.resolve().then(() => {
        controller.signal.throwIfAborted()
        return call(Object.freeze({ signal: controller.signal, timeoutMs: options.timeoutMs }))
      }).then(value => finish(undefined, value), error => finish(error === undefined ? new Error('外部交付调用被拒绝') : error))
    })
  } finally {
    clearTimeout(timer)
    if (cancel) options.signal?.removeEventListener('abort', cancel)
  }
}
function context(value: DeliveryContext): DeliveryContext {
  const c: DeliveryContext = { ...contract(value), key: deliveryActionKey(value) }
  if (value.key !== c.key) throw new Error('动作 key 与授权合同不匹配')
  if (value.deployment !== undefined) {
    if (!['health', 'rollback'].includes(c.kind)) throw new Error('动作不应包含部署依赖')
    c.deployment = outcome(value.deployment, deliveryActionKey({ ...c, kind: 'deploy' }))
    if (c.deployment.status !== 'succeeded' || !c.deployment.externalId) throw new Error('缺少成功部署的精确外部身份')
  }
  if (['health', 'rollback'].includes(c.kind) && !c.deployment) throw new Error('健康/回滚缺少部署依赖')
  if (value.healthFailure !== undefined) {
    c.healthFailure = outcome(value.healthFailure, deliveryActionKey({ ...c, kind: 'health' }))
    if (c.kind !== 'rollback' || c.healthFailure.status !== 'failed') throw new Error('回滚仅允许明确健康失败')
    assertOutcome({ ...c, kind: 'health', key: c.healthFailure.key }, c.healthFailure)
  }
  if (c.kind === 'rollback' && !c.healthFailure) throw new Error('回滚缺少明确健康失败')
  return c
}
function frozen<T extends object>(value: T): Readonly<T> {
  for (const child of Object.values(value)) if (child && typeof child === 'object') frozen(child)
  return Object.freeze(value)
}
function request(value: DeliveryRequest): DeliveryRequest {
  if (!value || !Array.isArray(value.actions) || value.actions.length > 4
    || !text(value.taskId) || !/^[a-f0-9]{64}$/.test(value.artifactHash)) throw new Error('外部交付合同无效')
  const bindings = value.actions.map(a => contract({ ...a, taskId: value.taskId, artifactHash: value.artifactHash }))
  if (bindings.some((a, i) => i > 0 && kinds.indexOf(a.kind) <= kinds.indexOf(bindings[i - 1]!.kind))) throw new Error('交付动作重复或顺序无效')
  const deploy = bindings.find(a => a.kind === 'deploy'), health = bindings.find(a => a.kind === 'health')
  if (bindings.some(a => ['health', 'rollback'].includes(a.kind) && (!deploy || a.target !== deploy.target))
    || bindings.some(a => a.kind === 'rollback') && !health) throw new Error('健康/回滚动作缺少同目标部署与健康检查')
  return { taskId: value.taskId, artifactHash: value.artifactHash,
    actions: bindings.map(({ kind, target, authorizationId, required }) => ({ kind, target, authorizationId, required })) }
}
function manifest(value: ExternalDeliveryManifest, input: DeliveryRequest): ExternalDeliveryManifest {
  if (!value || value.taskId !== input.taskId || value.artifactHash !== input.artifactHash
    || value.fileDelivery !== 'preserved' || !['completed', 'files-only', 'stopped'].includes(value.status)
    || !Array.isArray(value.actions) || value.actions.length > 8) throw new Error('交付 manifest 日志损坏')
  for (const a of value.actions) {
    const c = contract(a)
    if (c.taskId !== input.taskId || c.artifactHash !== input.artifactHash || a.key !== deliveryActionKey(c)
      || !['succeeded', 'failed', 'unknown', 'unauthorized', 'unavailable', 'conflict', 'skipped'].includes(a.state)) throw new Error('交付 manifest 动作身份损坏')
    if (a.outcome) {
      const r = outcome(a.outcome, a.key)
      if (r.status !== a.state) throw new Error('交付 manifest 结果冲突')
      assertOutcome(a, r)
    } else if (['succeeded', 'failed'].includes(a.state)) throw new Error('交付 manifest 缺少终态凭据')
  }
  return structuredClone(value)
}

/** 独立交付日志；每次连接 FULL 同步落盘，intent 不删除、不重置、不自动重试。 */
export class DeliveryJournal {
  readonly path: string
  constructor(directory: string) {
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    this.path = join(directory, 'delivery.sqlite')
    this.access(() => {})
  }
  private access<T>(fn: (db: DatabaseSync) => T): T {
    const db = new DatabaseSync(this.path)
    try {
      db.exec('PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;')
      db.exec(`CREATE TABLE IF NOT EXISTS delivery_actions(
        action_key TEXT PRIMARY KEY, context TEXT NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('intent','succeeded','failed','unknown')), outcome TEXT)`)
      db.exec(`CREATE TABLE IF NOT EXISTS delivery_runs(
        task_id TEXT NOT NULL, artifact_hash TEXT NOT NULL, version TEXT NOT NULL,
        request TEXT NOT NULL, manifest TEXT, PRIMARY KEY(task_id,artifact_hash))`)
      db.exec(`CREATE TABLE IF NOT EXISTS delivery_replicas(
        action_key TEXT PRIMARY KEY, configuration TEXT NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('reserved','ready')), cwd TEXT, base TEXT)`)
      return fn(db)
    } finally { db.close() }
  }
  private entry(db: DatabaseSync, key: string): DeliveryEntry | undefined {
    const row = db.prepare('SELECT context,state,outcome FROM delivery_actions WHERE action_key=?').get(key) as
      { context: string; state: DeliveryEntry['state']; outcome: string | null } | undefined
    if (!row) return undefined
    const c = context(JSON.parse(row.context) as DeliveryContext)
    if (c.key !== key || !['intent', 'unknown', 'succeeded', 'failed'].includes(row.state)) throw new Error('交付日志身份或状态损坏')
    const result = row.outcome === null ? undefined : outcome(JSON.parse(row.outcome) as DeliveryOutcome, key)
    if (result) assertOutcome(c, result)
    if ((row.state === 'intent' && result) || (row.state !== 'intent' && (!result || result.status !== row.state))) throw new Error('交付日志结果与状态冲突')
    return { context: c, state: row.state, ...(result ? { outcome: result } : {}) }
  }
  read(key: string): DeliveryEntry | undefined { return this.access(db => this.entry(db, key)) }
  private run(db: DatabaseSync, taskId: string, hash: string): DeliveryRun | undefined {
    const row = db.prepare('SELECT version,request,manifest FROM delivery_runs WHERE task_id=? AND artifact_hash=?').get(taskId, hash) as
      { version: string; request: string; manifest: string | null } | undefined
    if (!row) return undefined
    const r = request(JSON.parse(row.request))
    if (!text(row.version) || r.taskId !== taskId || r.artifactHash !== hash) throw new Error('交付请求日志身份损坏')
    return { version: row.version, request: r,
      ...(row.manifest === null ? {} : { manifest: manifest(JSON.parse(row.manifest), r) }) }
  }
  readRun(taskId: string, hash: string): DeliveryRun | undefined { return this.access(db => this.run(db, taskId, hash)) }
  private replica(db: DatabaseSync, key: string): DeliveryReplica | undefined {
    const row = db.prepare('SELECT configuration,state,cwd,base FROM delivery_replicas WHERE action_key=?').get(key) as
      { configuration: string; state: DeliveryReplica['state']; cwd: string | null; base: string | null } | undefined
    if (!row) return undefined
    if (!/^[a-f0-9]{64}$/.test(key) || !text(row.configuration)
      || !['reserved', 'ready'].includes(row.state)
      || (row.state === 'reserved' && (row.cwd !== null || row.base !== null))
      || (row.state === 'ready' && (!row.cwd || !isAbsolute(row.cwd)
        || (row.base !== null && !/^[a-f0-9]{40,64}$/.test(row.base))))) throw new Error('交付副本日志损坏')
    return { key, configuration: row.configuration, state: row.state,
      ...(row.state === 'ready' ? { cwd: row.cwd!, base: row.base } : {}) }
  }
  readReplica(key: string): DeliveryReplica | undefined { return this.access(db => this.replica(db, key)) }
  reserveReplica(key: string, configuration: string): { fresh: boolean; replica: DeliveryReplica } {
    if (!/^[a-f0-9]{64}$/.test(key) || !text(configuration)) throw new Error('交付副本配置无效')
    return this.access(db => {
      const insert = db.prepare("INSERT OR IGNORE INTO delivery_replicas VALUES(?,?,'reserved',NULL,NULL)").run(key, configuration)
      const replica = this.replica(db, key)!
      if (replica.configuration !== configuration) throw new Error('交付副本配置合同冲突')
      return { fresh: insert.changes === 1, replica }
    })
  }
  readyReplica(key: string, configuration: string, cwd: string, base: string | null): void {
    if (!text(cwd) || !isAbsolute(cwd) || (base !== null && !/^[a-f0-9]{40,64}$/.test(base))) throw new Error('交付副本身份无效')
    this.access(db => {
      const updated = db.prepare("UPDATE delivery_replicas SET state='ready',cwd=?,base=? WHERE action_key=? AND configuration=? AND state='reserved'")
        .run(cwd, base, key, configuration)
      if (updated.changes !== 1) throw new Error('交付副本 ready 合同冲突')
    })
  }
  prepareRun(version: string, input: DeliveryRequest): DeliveryRun {
    const r = request(input)
    if (!text(version)) throw new Error('交付成果版本无效')
    return this.access(db => {
      db.prepare('INSERT OR IGNORE INTO delivery_runs VALUES(?,?,?,?,NULL)').run(r.taskId, r.artifactHash, version, JSON.stringify(r))
      const entry = this.run(db, r.taskId, r.artifactHash)!
      if (entry.version !== version || JSON.stringify(entry.request) !== JSON.stringify(r)) throw new Error('交付请求的既有合同冲突，禁止省略或重做')
      return entry
    })
  }
  saveManifest(version: string, input: DeliveryRequest, value: ExternalDeliveryManifest): void {
    const r = request(input), m = manifest(value, r)
    this.access(db => {
      db.exec('BEGIN IMMEDIATE')
      try {
        const entry = this.run(db, r.taskId, r.artifactHash)
        if (!entry || entry.version !== version || JSON.stringify(entry.request) !== JSON.stringify(r)) throw new Error('交付 manifest 合同冲突')
        db.prepare('UPDATE delivery_runs SET manifest=? WHERE task_id=? AND artifact_hash=?').run(JSON.stringify(m), r.taskId, r.artifactHash)
        db.exec('COMMIT')
      } catch (error) { db.exec('ROLLBACK'); throw error }
    })
  }
  claim(value: DeliveryContext): { fresh: boolean; entry: DeliveryEntry } {
    const c = context(value)
    return this.access(db => {
      // 单个 INSERT 事务先持久化；唯一键决定跨进程唯一派发者。
      const insert = db.prepare("INSERT OR IGNORE INTO delivery_actions VALUES(?,?,'intent',NULL)").run(c.key, JSON.stringify(c))
      const entry = this.entry(db, c.key)
      if (!entry || JSON.stringify(entry.context) !== JSON.stringify(c)) throw new Error('动作 key 的既有合同冲突，禁止重做')
      return { fresh: insert.changes === 1, entry }
    })
  }
  save(value: DeliveryContext, result: DeliveryOutcome): DeliveryEntry {
    const c = context(value), r = outcome(result, c.key)
    assertOutcome(c, r)
    return this.access(db => {
      db.exec('BEGIN IMMEDIATE')
      try {
        const entry = this.entry(db, c.key)
        if (!entry || JSON.stringify(entry.context) !== JSON.stringify(c)) throw new Error('交付结果合同冲突')
        if (entry.state === 'succeeded' || entry.state === 'failed') {
          if (r.status !== 'unknown' && JSON.stringify(entry.outcome) !== JSON.stringify(r)) throw new Error('外部结果冲突，不能覆盖终态')
        } else db.prepare('UPDATE delivery_actions SET state=?,outcome=? WHERE action_key=?').run(r.status, JSON.stringify(r), c.key)
        const saved = this.entry(db, c.key)!
        db.exec('COMMIT')
        return saved
      } catch (error) { db.exec('ROLLBACK'); throw error }
    })
  }
}

/** 不读取模型计划中的授权；调用方必须从可信宿主配置构造此实例。 */
export class DeliveryCoordinator {
  private journal: DeliveryJournal
  private grants: DeliveryAuthorization[]
  private adapters: Partial<Record<DeliveryActionKind, DeliveryAdapter>> = {}
  private beforeAction?: DeliveryConfig['beforeAction']
  private timeoutMs: number
  constructor(journal: DeliveryJournal, config: DeliveryConfig = {}) {
    this.journal = journal
    this.grants = (config.authorizations ?? []).map(contract)
    this.beforeAction = config.beforeAction
    this.timeoutMs = timeout(config.timeoutMs ?? 30_000)
    for (const kind of kinds) {
      const adapter = config.adapters?.[kind]
      if (adapter && typeof adapter.execute === 'function' && typeof adapter.reconcile === 'function') {
        this.adapters[kind] = { execute: adapter.execute.bind(adapter), reconcile: adapter.reconcile.bind(adapter) }
      }
    }
  }
  private async perform(c: DeliveryContext, mode: 'execute' | 'reconcile', options: DeliveryRunOptions & { timeoutMs: number }): Promise<DeliveryActionManifest> {
    if (mode === 'execute' && !this.grants.some(g => JSON.stringify(g) === JSON.stringify(contract(c)))) return { ...c, state: 'unauthorized', reason: '缺少本任务的精确宿主授权' }
    const adapter = this.adapters[c.kind]
    if (mode === 'execute' && !adapter) return { ...c, state: 'unavailable', reason: '可信宿主未配置 execute/reconcile adapter' }
    try {
      options.signal?.throwIfAborted()
      if (this.beforeAction) await waitForAdapter(async () => this.beforeAction!(frozen(structuredClone(c))), options)
      options.signal?.throwIfAborted()
    }
    catch (error) { return { ...c, state: 'unknown', reason: message(error) } }
    let claimed: ReturnType<DeliveryJournal['claim']>
    try {
      if (mode === 'reconcile') {
        const entry = this.journal.read(c.key)
        if (!entry) return { ...c, state: 'skipped', reason: '只对账：没有持久 intent，不 claim、不派发' }
        if (JSON.stringify(entry.context) !== JSON.stringify(c)) throw new Error('动作 key 的既有合同冲突，禁止对账其他动作')
        claimed = { fresh: false, entry }
      } else claimed = this.journal.claim(c)
    } catch (error) {
      return { ...c, state: /冲突/.test(message(error)) ? 'conflict' : 'unknown', reason: message(error) }
    }
    if (claimed.entry.state === 'succeeded' || claimed.entry.state === 'failed') return { ...c, state: claimed.entry.state, outcome: claimed.entry.outcome }
    if (!adapter) return { ...c, state: 'unknown', reason: '既有外部动作未确认，缺少可信 reconcile adapter' }
    try {
      const result = outcome(await waitForAdapter(
        callOptions => adapter[claimed.fresh ? 'execute' : 'reconcile'](frozen(structuredClone(c)), callOptions), options), c.key)
      options.signal?.throwIfAborted()
      // deploy 成功凭据必须携带发布身份，后续 health/rollback 不得猜测目标版本。
      assertOutcome(c, result)
      const saved = this.journal.save(c, result)
      return { ...c, state: saved.state, outcome: saved.outcome }
    } catch (error) {
      // 调用或结果保存失败都可能已产生外部效果；保留 intent，下一次只 reconcile。
      return { ...c, state: 'unknown', reason: message(error) }
    }
  }
  async run(input: DeliveryRequest, mode: 'execute' | 'reconcile' = 'execute', runOptions: DeliveryRunOptions = {}): Promise<ExternalDeliveryManifest> {
    if (!['execute', 'reconcile'].includes(mode)) throw new Error('交付执行模式无效')
    const snapshot = request(input)
    const options = { signal: runOptions.signal, timeoutMs: timeout(runOptions.timeoutMs ?? this.timeoutMs) }
    const { taskId, artifactHash } = snapshot
    const bindings = snapshot.actions.map(a => contract({ ...a, taskId, artifactHash }))
    const actions: DeliveryActionManifest[] = []
    let blocked = false
    // 只对账消费已派发的精确持久合同；当前授权撤回不能阻止核对旧动作。
    const required = mode === 'execute' ? this.grants.filter(g => g.taskId === taskId && g.artifactHash === artifactHash && g.required) : []
    const absent = (g: DeliveryAuthorization) => !bindings.some(b => JSON.stringify(b) === JSON.stringify(g))
    for (const g of required.filter(g => ['commit', 'deploy'].includes(g.kind) && absent(g))) {
      actions.push({ ...g, key: deliveryActionKey(g), state: 'unauthorized', reason: '请求省略或修改了宿主 required 动作合同' })
      blocked = true
    }
    for (const binding of bindings) {
      const c: DeliveryContext = { ...binding, key: deliveryActionKey(binding) }
      const deployed = actions.find(a => a.kind === 'deploy')
      const checked = actions.find(a => a.kind === 'health')
      if (binding.kind === 'rollback' && checked?.state !== 'failed') {
        actions.push({ ...c, state: 'skipped', reason: '没有明确健康失败，不触发回滚' })
        continue
      }
      if ((blocked && !(binding.kind === 'rollback' && checked?.state === 'failed'))
        || (['health', 'rollback'].includes(binding.kind) && deployed?.state !== 'succeeded')) {
        actions.push({ ...c, state: 'skipped', reason: '前置动作未成功或交付已停办' })
        continue
      }
      if (['health', 'rollback'].includes(binding.kind)) c.deployment = deployed!.outcome
      if (binding.kind === 'rollback') c.healthFailure = checked!.outcome
      const result = await this.perform(context(c), mode, options)
      actions.push(result)
      if (result.state === 'unknown' || result.state === 'conflict'
        || (result.required && result.state !== 'succeeded')) blocked = true
    }
    for (const g of required.filter(g => absent(g)
      && (g.kind === 'health' && actions.some(a => a.kind === 'deploy' && a.state === 'succeeded')
        || g.kind === 'rollback' && actions.some(a => a.kind === 'health' && a.state === 'failed')))) {
      actions.push({ ...g, key: deliveryActionKey(g), state: 'unauthorized', reason: '请求省略或修改了宿主 required 条件动作合同' })
      blocked = true
    }
    const failed = actions.some(a => !['succeeded', 'skipped'].includes(a.state))
    return { taskId, artifactHash, fileDelivery: 'preserved',
      status: blocked ? 'stopped' : failed || !actions.length ? 'files-only' : 'completed', actions }
  }
}

export interface GitCommitDeliveryOptions {
  cwd: string
  sourceCwd: string
  paths: readonly string[]
  author: { name: string; email: string }
  /** 提交到独立引用而不改变 HEAD/index；正式流水线优先使用专属交付副本。 */
  preserveWorkspace?: boolean
  /** 交付副本的物理目录可随机生成，但授权 target 必须固定且精确匹配。 */
  target?: string
  base?: string | null
}
async function metadataNodes(path: string): Promise<void> {
  const stat = await lstat(path)
  if (stat.isSymbolicLink() || (stat.isFile() && stat.nlink !== 1)
    || (!stat.isFile() && !stat.isDirectory())) throw new Error('Git 元数据含链接或非普通节点')
  if (stat.isDirectory()) for (const entry of await readdir(path)) await metadataNodes(join(path, entry))
}
/** 复制/fetch 之前也要校验，不能先消费不可信 upload-pack 配置再检查副本。 */
export async function assertGitCommitTarget(config: GitCommitDeliveryOptions, c: Readonly<DeliveryContext>): Promise<void> {
  const paths = [...config.paths].sort()
  const runGit = (args: string[]) => git(config.cwd, ['--literal-pathspecs', ...args])
  if (c.kind !== 'commit' || c.target !== (config.target ?? config.cwd) || !isAbsolute(config.cwd) || !isAbsolute(config.sourceCwd)
    || !text(config.author.name) || !text(config.author.email) || /[\r\n<>]/.test(config.author.name + config.author.email)) throw new Error('提交 adapter 目标或作者配置无效')
  if (!paths.length || new Set(paths).size !== paths.length || paths.some(p => !text(p) || isAbsolute(p)
    || p.includes('\\') || p.split('/').some(s => !s || s === '.' || s === '..' || s.toLowerCase() === '.git'))) throw new Error('提交授权路径越界或涉及 Git 元数据')
  const cwd = await canonicalWorkspace(config.cwd)
  const source = await canonicalWorkspace(config.sourceCwd)
  const metadata = join(cwd, '.git')
  if (cwd !== config.cwd || contains(source, cwd) || contains(cwd, source)
    || !(await lstat(metadata)).isDirectory() || await realpath(metadata) !== metadata) throw new Error('提交必须使用来源之外的独立成果仓库')
  await metadataNodes(metadata)
  const common = (await runGit(['rev-parse', '--path-format=absolute', '--git-common-dir'])).stdout.trim()
  const sourceCommon = (await git(source, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).stdout.trim()
  if (await realpath(common) !== metadata || await realpath(sourceCommon) === metadata) throw new Error('提交仓库与来源共享 Git 元数据')
  const alternates = await lstat(join(metadata, 'objects', 'info', 'alternates')).catch((e: NodeJS.ErrnoException) => {
    if (e.code === 'ENOENT') return undefined
    throw e
  })
  if (alternates) throw new Error('成果仓库不能共享来源对象库')
  const local = (await runGit(['config', '--local', '--no-includes', '--list', '-z'])).stdout.split('\0').filter(Boolean)
  const safe = /^(?:core\.(?:repositoryformatversion|filemode|logallrefupdates|ignorecase|precomposeunicode)|remote\.[^.]+\.(?:url|fetch)|branch\.[^.]+\.(?:remote|merge)|user\.(?:name|email))$/i
  if (local.some(x => {
    const [key, value] = x.split('\n')
    return !safe.test(key!) && !(key?.toLowerCase() === 'core.bare' && value === 'false')
  })) throw new Error('成果仓库配置含非可信过滤器、include 或执行/路径配置')
}
/** 仅适用于宿主持有排他租约的独立成果仓库；不 push、不部署、不写来源。 */
export function createGitCommitAdapter(options: GitCommitDeliveryOptions): DeliveryAdapter {
  const config = structuredClone(options)
  const runGit = (args: string[]) => git(config.cwd, ['--literal-pathspecs', ...args])
  const paths = [...config.paths].sort()
  const ref = (c: Readonly<DeliveryContext>) => `refs/onenpc/delivery/${c.key}`
  async function indexGit(index: string, args: string[]) {
    const env: NodeJS.ProcessEnv = { ...process.env }
    for (const key of Object.keys(env)) if (key.startsWith('GIT_')) delete env[key]
    Object.assign(env, { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_TERMINAL_PROMPT: '0', GIT_INDEX_FILE: index })
    return promisify(execFile)('git', ['-c', 'core.hooksPath=', '-c', 'core.fsmonitor=false',
      '-c', 'core.autocrlf=false', '--literal-pathspecs', ...args], {
      cwd: config.cwd, env, shell: false, timeout: 30_000, maxBuffer: 8_000_000,
    })
  }
  const validate = (c: Readonly<DeliveryContext>) => assertGitCommitTarget(config, c)
  const marker = (c: Readonly<DeliveryContext>) => `Delivery-Key: ${c.key}\nDelivery-Artifact: ${c.artifactHash}`
  async function committedHash(id: string, parent: string, untracked: string[]): Promise<string> {
    const changed = (await runGit(['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--name-only', '-z', parent, id])).stdout.split('\0').filter(Boolean).sort()
    if (!changed.length || changed.some(p => !paths.includes(p))) throw new Error('提交凭据含范围外路径或空成果')
    if (new Set(untracked).size !== untracked.length || untracked.some(p => !changed.includes(p)
      || !paths.includes(p) || !text(p))) throw new Error('提交未跟踪路径凭据无效')
    for (const path of untracked) {
      if ((await runGit(['ls-tree', '-z', parent, '--', path])).stdout) throw new Error('未跟踪路径凭据实际已有基线')
    }
    const files = []
    for (const path of changed) {
      const entry = (await runGit(['ls-tree', '-z', id, '--', path])).stdout
      if (entry && !/^(100644|100755) blob /.test(entry)) throw new Error('提交凭据含非普通文件')
      const content = entry ? (await runGit(['show', `${id}:${path}`])).stdout : null
      files.push({ path, content })
    }
    // capture 对未跟踪文件只保存正文，不含 diff；提交后按原始暂存形态重建同一 hash。
    const tracked = changed.filter(p => !untracked.includes(p))
    const diff = tracked.length ? (await runGit(['diff', '--no-ext-diff', '--no-textconv', parent, id, '--', ...tracked])).stdout : ''
    return digest(JSON.stringify({ files, diff }))
  }
  return {
    async execute(c) {
      let committing = false
      let temporary: string | undefined
      try {
        await validate(c)
        const staged = (await runGit(['diff', '--cached', '--name-only', '-z'])).stdout.split('\0').filter(Boolean)
        if (staged.some(p => !paths.includes(p))) throw new Error('拒绝范围外既有暂存')
        const snapshot = await capture(config.cwd, paths, c.key)
        if (!snapshot.files.length || snapshot.hash !== c.artifactHash) throw new Error('当前成果 hash 与授权不匹配')
        const untracked = (await runGit(['ls-files', '--others', '-z'])).stdout.split('\0').filter(Boolean).sort()
        const base = await gitBase(config.cwd)
        if (config.base !== undefined && base !== config.base) throw new Error('交付副本提交基线与持久身份不匹配')
        const empty = base ?? (await runGit(['hash-object', '-t', 'tree', '/dev/null'])).stdout.trim()
        if (config.preserveWorkspace) {
          temporary = await mkdtemp(join(tmpdir(), 'npc-delivery-index-'))
          await indexGit(join(temporary, 'index'), base ? ['read-tree', base] : ['read-tree', '--empty'])
        }
        const stageGit = (args: string[]) => temporary ? indexGit(join(temporary, 'index'), args) : runGit(args)
        await stageGit(['add', '--', ...paths])
        // 无 HEAD 时 capture 的回退 diff 不含已暂存新文件，直接核对原始正文。
        const currentFiles = base === null && !temporary ? await Promise.all(snapshot.files.map(async file => {
          const full = resolve(config.cwd, file.path)
          const stat = await lstat(full)
          if (!stat.isFile() || stat.nlink !== 1 || !contains(config.cwd, await realpath(full))) throw new Error('暂存期间成果文件身份变化')
          return { path: file.path, content: await readFile(full, 'utf8') }
        })) : (await capture(config.cwd, paths, c.key)).files
        if (JSON.stringify(currentFiles) !== JSON.stringify(snapshot.files)
          || await gitBase(config.cwd) !== base) throw new Error('暂存期间成果或基线变化')
        await stageGit(['diff', '--no-ext-diff', '--no-textconv', '--quiet'])
        const stagedNow = (await stageGit(['diff', '--cached', '--name-only', '-z'])).stdout.split('\0').filter(Boolean)
        if (stagedNow.some(p => !paths.includes(p))) throw new Error('暂存含额外路径')
        const tree = (await stageGit(['write-tree'])).stdout.trim()
        if (await committedHash(tree, empty, untracked) !== c.artifactHash) throw new Error('实际暂存 tree 与授权成果 hash 不匹配')
        committing = true
        const author = ['-c', `user.name=${config.author.name}`, '-c', `user.email=${config.author.email}`, '-c', 'commit.gpgSign=false']
        const body = `插件任务交付\n\nDelivery-Untracked: ${JSON.stringify(untracked)}\n${marker(c)}`
        let id: string
        if (config.preserveWorkspace) {
          id = (await runGit([...author, 'commit-tree', tree, ...(base ? ['-p', base] : []), '-m', body])).stdout.trim()
          // CAS 创建独立引用；即使落盘/返回失败，恢复只读取该 key 的引用。
          await runGit(['update-ref', ref(c), id, '0'.repeat(id.length)])
        } else {
          await runGit([...author, 'commit', '--no-gpg-sign', '-m', body])
          id = (await runGit(['rev-parse', 'HEAD'])).stdout.trim()
        }
        if (await committedHash(id, empty, untracked) !== c.artifactHash) throw new Error('实际提交与成果 hash 不匹配')
        return { key: c.key, status: 'succeeded', externalId: id, evidence: `实际 Git commit ${id}；成果 ${c.artifactHash}；路径 ${paths.join(', ')}` }
      } catch (error) {
        return { key: c.key, status: committing ? 'unknown' : 'failed', evidence: message(error) }
      } finally { if (temporary) await rm(temporary, { recursive: true, force: true }) }
    },
    async reconcile(c) {
      try {
        await validate(c)
        const ids = config.preserveWorkspace
          ? (await runGit(['rev-parse', '--verify', ref(c)]).catch(() => ({ stdout: '' }))).stdout.trim().split('\n').filter(Boolean)
          : (await runGit(['log', '--all', '--format=%H', '--fixed-strings', `--grep=Delivery-Key: ${c.key}`])).stdout.trim().split('\n').filter(Boolean)
        const matches = []
        for (const id of ids) {
          const body = (await runGit(['show', '-s', '--format=%B', id])).stdout
          if (!body.endsWith(`${marker(c)}\n\n`) && !body.endsWith(`${marker(c)}\n`)) continue
          const lines = body.split('\n').filter(line => line.startsWith('Delivery-Untracked: '))
          if (lines.length !== 1) throw new Error('提交缺少唯一原始暂存形态凭据')
          const untracked: unknown = JSON.parse(lines[0]!.slice('Delivery-Untracked: '.length))
          if (!Array.isArray(untracked) || untracked.some(p => typeof p !== 'string')) throw new Error('提交暂存凭据格式无效')
          const parents = (await runGit(['rev-list', '--parents', '-n', '1', id])).stdout.trim().split(' ').slice(1)
          const parent = parents[0] ?? (await runGit(['hash-object', '-t', 'tree', '/dev/null'])).stdout.trim()
          if (parents.length > 1 || (config.base !== undefined && (parents[0] ?? null) !== config.base)
            || await committedHash(id, parent, untracked) !== c.artifactHash) throw new Error('精确提交凭据与授权成果不匹配')
          matches.push(id)
        }
        if (matches.length !== 1) return { key: c.key, status: 'unknown', evidence: '精确 key 未找到唯一可核验提交；禁止重做' }
        return { key: c.key, status: 'succeeded', externalId: matches[0], evidence: `实际 Git commit ${matches[0]}；成果 ${c.artifactHash}；路径 ${paths.join(', ')}` }
      } catch (error) { return { key: c.key, status: 'unknown', evidence: message(error) } }
    },
  }
}
