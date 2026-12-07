import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { chmodSync } from 'node:fs'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { SessionPersistence } from '@deepseek-ai/dsh-session-persistence'
import { validateJsonSchemaValue, type ObjectJsonSchema } from '@deepseek-ai/dsh-tools'
import type { Task, Attempt } from './domain.ts'
import type { RunInput, RunResult, Reconciliation } from './pipeline.ts'
import type { ExecutionEndpoint, ExecutionIdentity } from './execution-control.ts'
import { exactExecutionIdentity, identitySnapshot } from './execution-control.ts'
import { assertContainerStopReceipt, containerStopKey, type ContainerTerminationJournal, type ContainerStopReceipt } from './container.ts'
import { assertSingleProcessReceipt, singleProcessKey, type SingleProcessIdentity, type SingleProcessReceipt, type SingleProcessTerminationJournal } from './isolation.ts'

export interface RecoveryReconciliation extends Reconciliation {
  result?: RunResult
  evidence?: 'activation-disposed' | 'journal-completed' | 'session-completed'
}

interface Binding {
  taskId: string
  attemptId: string
  role: string
  inputHash: string
  rootId: string
  round?: number
  startAt?: string
}
interface Entry extends Binding {
  childId?: string
  messageId?: string
  result?: RunResult
  disposed?: true
  disposedIdentity?: ExecutionIdentity
  control?: { endpoint: ExecutionEndpoint; identity: ExecutionIdentity }
}
const hash = (text: string) => createHash('sha256').update(text).digest('hex')

/** 独立于任务投影提交；每次事务同步落盘，回调失败不丢执行事实。 */
export class RecoveryJournal {
  private path: string
  constructor(directory: string) { this.path = join(directory, 'recovery.sqlite') }
  /** The pipeline must persist the reserved epoch and reuse it on recovery, never reconstruct from PID. */
  singleProcesses(): SingleProcessTerminationJournal {
    type ProcessEntry = { identity: SingleProcessIdentity; pid?: number; receipt?: SingleProcessReceipt }
    const access = (identity: SingleProcessIdentity, change: (entry: ProcessEntry | undefined) => ProcessEntry | undefined) => this.access(db => {
      const key = singleProcessKey(identity)
      db.exec('CREATE TABLE IF NOT EXISTS single_processes(binding TEXT PRIMARY KEY, body TEXT NOT NULL)')
      db.exec('BEGIN IMMEDIATE')
      try {
        const row = db.prepare('SELECT body FROM single_processes WHERE binding=?').get(key) as { body: string } | undefined
        const entry = row ? JSON.parse(row.body) as ProcessEntry : undefined
        if (entry && singleProcessKey(entry.identity) !== key) throw new Error('单进程持久身份损坏')
        const next = change(entry)
        if (next) db.prepare('INSERT INTO single_processes VALUES(?,?) ON CONFLICT(binding) DO UPDATE SET body=excluded.body').run(key, JSON.stringify(next))
        db.exec('COMMIT')
        return next
      } catch (error) { db.exec('ROLLBACK'); throw error }
    })
    return {
      reserve: identity => {
        access(identity, entry => {
          if (entry) throw new Error('单进程 epoch 已使用，禁止重派')
          return { identity: { ...identity } }
        })
      },
      started: (identity, pid) => {
        if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('单进程 PID 无效')
        access(identity, entry => {
          if (!entry || entry.receipt || entry.pid !== undefined && entry.pid !== pid) throw new Error('单进程启动身份冲突')
          return { ...entry, pid }
        })
      },
      closed: receipt => {
        assertSingleProcessReceipt(receipt, receipt.identity)
        access(receipt.identity, entry => {
          if (!entry || entry.pid !== receipt.pid) throw new Error('单进程关闭回执没有同身份启动/预留记录')
          if (entry.receipt && JSON.stringify(entry.receipt) !== JSON.stringify(receipt)) throw new Error('单进程关闭回执不可覆盖')
          return { ...entry, receipt: JSON.parse(JSON.stringify(receipt)) as SingleProcessReceipt }
        })
      },
      read: identity => {
        const entry = access(identity, entry => {
          if (entry?.receipt) {
            assertSingleProcessReceipt(entry.receipt, identity)
            if (entry.pid !== entry.receipt.pid) throw new Error('单进程关闭 PID 损坏')
          }
          return entry
        })
        return entry?.receipt
      },
    }
  }
  /** Pass this same adapter to runContainer and recoverContainer; do not store it in task projections. */
  containerStops(): ContainerTerminationJournal {
    type StopEntry = { reference: ContainerStopReceipt['reference']; receipt?: ContainerStopReceipt }
    const access = (key: string, change: (entry: StopEntry | undefined) => StopEntry | undefined) => this.access(db => {
      db.exec('CREATE TABLE IF NOT EXISTS container_stops(binding TEXT PRIMARY KEY, body TEXT NOT NULL)')
      db.exec('BEGIN IMMEDIATE')
      try {
        const row = db.prepare('SELECT body FROM container_stops WHERE binding=?').get(key) as { body: string } | undefined
        const entry = row ? JSON.parse(row.body) as StopEntry : undefined
        const next = change(entry)
        if (next) db.prepare('INSERT INTO container_stops VALUES(?,?) ON CONFLICT(binding) DO UPDATE SET body=excluded.body').run(key, JSON.stringify(next))
        db.exec('COMMIT')
        return next
      } catch (error) { db.exec('ROLLBACK'); throw error }
    })
    return {
      stopping: (runtime, reference) => {
        const key = containerStopKey(runtime, reference)
        if (!/^[a-f0-9]{64}$/.test(reference.id)) throw new Error('OCI 停止意图缺少固定 ID')
        access(key, entry => {
          if (entry && (containerStopKey(runtime, entry.reference) !== key || entry.reference.id !== reference.id)) throw new Error('OCI 停止意图身份冲突')
          return entry ?? { reference: { ...reference } }
        })
      },
      stopped: receipt => {
        assertContainerStopReceipt(receipt, receipt.runtime, receipt.reference)
        const key = containerStopKey(receipt.runtime, receipt.reference)
        access(key, entry => {
          if (!entry || containerStopKey(receipt.runtime, entry.reference) !== key
            || entry.reference.id !== receipt.reference.id) throw new Error('OCI 停止回执没有同身份停止意图')
          if (entry.receipt && JSON.stringify(entry.receipt) !== JSON.stringify(receipt)) throw new Error('OCI 停止回执不可覆盖')
          return { ...entry, receipt: JSON.parse(JSON.stringify(receipt)) as ContainerStopReceipt }
        })
      },
      read: (runtime, reference) => {
        const entry = access(
          containerStopKey(runtime, reference), entry => {
            if (!entry) return
            if (containerStopKey(runtime, entry.reference) !== containerStopKey(runtime, reference)
              || (reference.id !== undefined && entry.reference.id !== reference.id)) return
            if (entry.receipt) {
              assertContainerStopReceipt(entry.receipt, runtime, reference)
              if (entry.reference.id !== entry.receipt.reference.id) throw new Error('OCI 停止意图与回执固定 ID 损坏')
            }
            return entry
          })
        return entry?.receipt
      },
    }
  }
  private access<T>(action: (db: DatabaseSync) => T): T {
    const db = new DatabaseSync(this.path)
    try {
      chmodSync(this.path, 0o600)
      db.exec('PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;')
      db.exec('CREATE TABLE IF NOT EXISTS executions(task_id TEXT NOT NULL, attempt_id TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(task_id, attempt_id))')
      return action(db)
    } finally { db.close() }
  }
  begin(input: RunInput, rootId: string, attempt?: Attempt): Binding {
    if (attempt && (attempt.id !== input.attemptId || attempt.role !== input.role || attempt.input !== input.prompt)) throw new Error('派发与台账执行绑定不匹配')
    const binding = { taskId: input.taskId, attemptId: input.attemptId, role: input.role, inputHash: hash(input.prompt), rootId,
      round: attempt?.round, startAt: attempt?.startAt }
    this.access(db => db.prepare('INSERT INTO executions VALUES(?,?,?)').run(binding.taskId, binding.attemptId, JSON.stringify(binding)))
    return binding
  }
  private update(binding: Binding, change: (entry: Entry) => Entry) {
    this.access(db => {
      db.exec('BEGIN IMMEDIATE')
      try {
        const row = db.prepare('SELECT body FROM executions WHERE task_id=? AND attempt_id=?').get(binding.taskId, binding.attemptId) as { body: string } | undefined
        if (!row) throw new Error('执行恢复记录缺失')
        const entry = JSON.parse(row.body) as Entry
        if (Object.entries(binding).some(([key, value]) => entry[key as keyof Binding] !== value)) throw new Error('执行恢复绑定不匹配')
        db.prepare('UPDATE executions SET body=? WHERE task_id=? AND attempt_id=?').run(JSON.stringify(change(entry)), binding.taskId, binding.attemptId)
        db.exec('COMMIT')
      } catch (error) { db.exec('ROLLBACK'); throw error }
    })
  }
  accepted(binding: Binding, childId: string, messageId?: string) {
    if (childId !== binding.attemptId) throw new Error('宿主返回非预留子会话身份')
    this.update(binding, entry => {
      if (entry.childId && (entry.childId !== childId || entry.messageId !== messageId)) throw new Error('激活身份冲突')
      return { ...entry, childId, messageId }
    })
  }
  output(binding: Binding, result: RunResult) {
    this.update(binding, entry => {
      if (entry.childId !== result.childId || entry.messageId !== result.messageId || entry.rootId !== result.rootId) throw new Error('执行结果归属不匹配')
      if (entry.result && JSON.stringify(entry.result) !== JSON.stringify(result)) throw new Error('执行结果冲突')
      return { ...entry, result }
    })
  }
  disposed(binding: Binding) {
    this.update(binding, entry => {
      if (entry.childId !== entry.attemptId) throw new Error('未受理的执行不能写终止回执')
      return { ...entry, disposed: true, ...(entry.control ? { disposedIdentity: { ...entry.control.identity } } : {}) }
    })
  }
  control(binding: Binding, endpoint: ExecutionEndpoint, identity: ExecutionIdentity) {
    this.update(binding, entry => {
      if (!identitySnapshot(identity) || identity.taskId !== entry.taskId || identity.attemptId !== entry.attemptId || identity.rootId !== entry.rootId
        || identity.childId !== entry.childId || identity.messageId !== entry.messageId) throw new Error('取消控制与精确激活身份不匹配')
      const control = { endpoint, identity }
      if (entry.control && JSON.stringify(entry.control) !== JSON.stringify(control)) throw new Error('取消控制身份冲突')
      return { ...entry, control }
    })
  }
  read(task: Task, attempt: Attempt): Entry | undefined {
    const row = this.access(db => db.prepare('SELECT body FROM executions WHERE task_id=? AND attempt_id=?').get(task.id, attempt.id)) as { body: string } | undefined
    if (!row) return undefined
    const entry = JSON.parse(row.body) as Entry
    if (entry.taskId !== task.id || entry.attemptId !== attempt.id || entry.role !== attempt.role
      || entry.inputHash !== hash(attempt.input) || entry.rootId !== task.rootId
      || entry.round !== attempt.round || entry.startAt !== attempt.startAt
      || entry.childId !== attempt.childId || (attempt.messageId !== undefined && entry.messageId !== attempt.messageId)) {
      throw new Error('恢复记录与当前任务/执行/激活绑定不匹配')
    }
    if (entry.disposed !== undefined && entry.disposed !== true) throw new Error('恢复终止标记损坏')
    if (entry.control && (!identitySnapshot(entry.control.identity) || entry.control.identity.taskId !== entry.taskId || entry.control.identity.attemptId !== entry.attemptId
      || entry.control.identity.rootId !== entry.rootId || entry.control.identity.childId !== entry.childId
      || entry.control.identity.messageId !== entry.messageId || !entry.control.identity.epoch)) throw new Error('精确取消绑定损坏')
    if (entry.disposed && entry.control && (!identitySnapshot(entry.disposedIdentity)
      || !exactExecutionIdentity(entry.disposedIdentity!, entry.control.identity))
      || entry.disposedIdentity && (!entry.disposed || !entry.control)) throw new Error('精确终止回执缺失或身份损坏')
    if (entry.childId !== entry.attemptId || (entry.messageId !== undefined && (typeof entry.messageId !== 'string' || !entry.messageId))) throw new Error('恢复激活身份损坏')
    if (entry.result !== undefined && (!entry.result || entry.result.childId !== entry.childId || entry.result.messageId !== entry.messageId
      || entry.result.rootId !== entry.rootId || typeof entry.result.output !== 'string'
      || Object.keys(entry.result).some(key => !['childId', 'messageId', 'rootId', 'output', 'structured', 'stopReason', 'diagnostic'].includes(key))
      || (entry.result.stopReason !== undefined && typeof entry.result.stopReason !== 'string')
      || (entry.result.diagnostic !== undefined && typeof entry.result.diagnostic !== 'string'))) throw new Error('恢复结果内容损坏')
    return entry
  }
}

/** 只读原始存储，不使用会补 interrupted 标记的 sessionQuery 冷态投影。 */
export async function readSavedResult(
  persistence: Pick<SessionPersistence, 'open'>, task: Task, attempt: Attempt,
  signal: AbortSignal, schema?: ObjectJsonSchema,
): Promise<RunResult | undefined> {
  if (!task.rootId || !attempt.childId || !attempt.messageId || attempt.childId !== attempt.id) return undefined
  const handle = await persistence.open(attempt.childId as SessionId, 'read', { signal })
  try {
    if (handle.id !== attempt.childId || handle.header.id !== attempt.childId
      || handle.header.parentSession !== task.rootId || handle.header.origin !== 'subagent'
      || handle.inheritedEventCount !== 0) return undefined
    const { events } = await handle.read(0, undefined, { signal })
    signal.throwIfAborted()
    if (events.some((event, index) => event.seq !== index)) return undefined
    const descriptors = events.filter(e => e.type === 'subagent/descriptor')
    if (descriptors.length !== 1) return undefined
    const descriptor = descriptors[0]!.data
    if (descriptor.version !== 1 || descriptor.mode !== 'one-shot' || descriptor.provider !== 'spawn') return undefined
    const messages = events.filter(e => e.type === 'user/message')
    if (messages.length !== 1 || messages[0]!.data.id !== attempt.messageId
      || messages[0]!.data.content.length !== 1 || messages[0]!.data.content[0]?.type !== 'text'
      || messages[0]!.data.content[0].text !== attempt.input) return undefined
    const splices = events.filter(e => e.type === 'agent/inbox/spliced')
    // 只接受一次入队、一次在该 turn 内取走；替换、取消或后续输入不猜测。
    if (splices.length !== 2) return undefined
    const inserted = splices[0]!.data
    const claimed = splices[1]!.data
    if (inserted.start !== 0 || inserted.removedCount || inserted.outcome || inserted.inserted.length !== 1
      || inserted.inserted[0]?.id !== attempt.messageId || claimed.target !== inserted.target
      || claimed.start !== 0 || claimed.removedCount !== 1 || claimed.inserted.length || claimed.outcome) return undefined
    const starts = events.filter(e => e.type === 'turn/start')
    const ends = events.filter(e => e.type === 'turn/end')
    if (starts.length !== 1 || ends.length !== 1) return undefined
    const start = starts[0]!, end = ends[0]!
    if (end.data.reason.kind !== 'completed' || end.data.turn !== start.data.turn || events.at(-1) !== end
      || splices[0]!.seq >= start.seq || splices[1]!.seq <= start.seq
      || messages[0]!.seq <= splices[1]!.seq || messages[0]!.seq >= end.seq) return undefined
    const steps = events.filter(e => e.type === 'step/start')
    const stepEnds = events.filter(e => e.type === 'step/end')
    if (!steps.length || steps.length !== stepEnds.length || steps.some((step, index) =>
      step.data.turn !== start.data.turn || step.seq <= start.seq || stepEnds[index]!.data.turn !== start.data.turn
      || stepEnds[index]!.data.step !== step.data.step || stepEnds[index]!.seq <= step.seq
      || stepEnds[index]!.seq >= end.seq)) return undefined
    const assistants = events.filter(e => e.type === 'assistant/message')
    if (assistants.some(e => e.data.interrupted || e.data.turn !== start.data.turn || e.seq >= end.seq)) return undefined
    // 流式 fallback 和嵌套 PTC 捕获缺少稳定重建合同，不能补造完整结果。
    const last = assistants.filter(e => e.data.message.content.length).at(-1)
    if (!last) return undefined
    let structured: unknown
    const calls = events.filter(e => e.type === 'tool/call')
    const allowed = attempt.role === 'work' ? ['npc_read', 'npc_write', 'npc_delete', 'structured_output']
      : schema ? ['npc_read', 'structured_output'] : []
    if (calls.some(e => !allowed.includes(e.data.name))) return undefined
    if (schema) {
      const captures = calls.filter(e => e.data.name === 'structured_output')
      if (captures.length !== 1) return undefined
      const call = captures[0]!
      if (calls.at(-1) !== call || call.data.turn !== start.data.turn
        || call.data.step !== steps.at(-1)!.data.step || call.seq >= stepEnds.at(-1)!.seq) return undefined
      const results = events.filter(e => e.type === 'tool/result').filter(e => e.data.message.toolCallId === call.data.callId
        && e.data.turn === call.data.turn && e.data.step === call.data.step)
      if (results.length !== 1 || results[0]!.seq <= call.seq || results[0]!.seq >= end.seq
        || results[0]!.data.message.isError) return undefined
      structured = JSON.parse(call.data.arguments)
      if (validateJsonSchemaValue(schema, structured).length) return undefined
    }
    return { childId: attempt.childId, messageId: attempt.messageId, rootId: task.rootId,
      output: last.data.message.content.filter(b => b.type === 'text').map(b => b.type === 'text' ? b.text : '').join('\n'),
      structured, stopReason: 'completed' }
  } finally { await handle.close() }
}
