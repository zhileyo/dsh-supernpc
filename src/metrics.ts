import type { Task } from './domain.ts'
import type { Event } from './store.ts'
import { canDeliver } from './domain.ts'
import { currentTaskReviews, taskDeliveryEvidence } from './delivery-evidence.ts'
import { flowPolicy } from './flow-policy.ts'

/** 未留运行来源的历史任务默认待核；执行来源只由可信宿主写入。 */
export type MetricTask = Task & { executionKind?: 'harness' | 'simulation' }
export interface MetricSample { task: MetricTask; events: readonly Event[] }
export interface MetricWindow { sessionId: string; from?: string; to?: string }
export interface MetricRatio { numerator: number; denominator: number; value: number | null }
export interface TaskMetrics {
  version: 1
  sessionId: string
  window: { from: string | null; to: string | null; basis: 'received-at' }
  counts: {
    received: number; real: number; simulation: number; unverified: number
    queued: number; running: number; stopped: number; delivered: number; canceled: number
    worked: number; qualityRejected: number; interventions: number; automaticDelivered: number
  }
  rates: { automaticDelivery: MetricRatio; qualityRejection: MetricRatio; interventionsPerTask: MetricRatio }
  /** 当前无不可恢复失败终态；停办不得擅自并入结案分母。 */
  terminalFailureSupported: false
}

const interventions = new Set([
  'stop-requested', 'cancel-requested', 'resumed', 'plan-revised', 'criteria-revised',
  'grade-changed', 'budget-expanded', 'manual-decision',
])
function ratio(numerator: number, denominator: number): MetricRatio {
  return { numerator, denominator, value: denominator ? numerator / denominator : null }
}
function boundary(value: string | undefined) {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/.test(value)
    || !Number.isFinite(Date.parse(value))) throw new Error('统计时间须为带时区的 ISO 时间')
  return Date.parse(value)
}
function validDelivery(task: MetricTask) {
  const delivery = task.delivery
  const artifact = task.artifacts.at(-1)
  if (!delivery?.report.trim() || !artifact || delivery.version !== artifact.id
    || !/^[a-f0-9]{64}$/.test(artifact.hash)) return false
  const worker = task.attempts.find(a => a.id === artifact.attemptId)
  const completed = (id: string) => {
    const attempt = task.attempts.find(a => a.id === id)
    return Boolean(attempt?.childId && attempt.messageId && attempt.state === 'settled'
      && attempt.stopReason === 'completed' && !attempt.error && attempt.output?.trim())
  }
  if (!worker || !['work', 'answer'].includes(worker.role) || !completed(worker.id)) return false
  const evidence = taskDeliveryEvidence(task, artifact, delivery.report)
  if (!canDeliver(evidence) || !evidence.reviews.every(r => r.attemptId && completed(r.attemptId))) return false
  if (flowPolicy(task).audit) {
    const audit = currentTaskReviews(task, artifact.id).findLast(r => r.role === 'audit')
    const child = audit && task.attempts.find(a => a.id === audit.attemptId)?.childId
    if (!audit || !completed(audit.attemptId) || task.audit?.attemptId !== audit.attemptId
      || !child || evidence.reviews.some(r => task.attempts.find(a => a.id === r.attemptId)?.childId === child)
      || !canDeliver({ ...evidence, required: ['review'], reviews: [{ ...audit, role: 'review' }],
        observations: (task.observations ?? []).filter(o => o.version === artifact.id && o.attemptId === audit.attemptId) })) return false
  }
  return true
}

/** 按受理时间筛选整批任务，计算当前结果；不从已加载的 UI 分页推导成功率。 */
export function buildMetrics(samples: readonly MetricSample[], options: MetricWindow): TaskMetrics {
  if (typeof options.sessionId !== 'string' || !options.sessionId.trim()) throw new Error('统计会话标识缺失')
  const from = boundary(options.from), to = boundary(options.to)
  if (from !== undefined && to !== undefined && from >= to) throw new Error('统计窗口开始须早于结束')
  const result: TaskMetrics = {
    version: 1, sessionId: options.sessionId,
    window: { from: options.from ?? null, to: options.to ?? null, basis: 'received-at' },
    counts: { received: 0, real: 0, simulation: 0, unverified: 0, queued: 0, running: 0,
      stopped: 0, delivered: 0, canceled: 0, worked: 0, qualityRejected: 0,
      interventions: 0, automaticDelivered: 0 },
    rates: { automaticDelivery: ratio(0, 0), qualityRejection: ratio(0, 0), interventionsPerTask: ratio(0, 0) },
    terminalFailureSupported: false,
  }
  const seen = new Set<string>()
  let dialogueClosed = 0
  for (const { task, events } of samples) {
    if (task.sessionId !== options.sessionId || seen.has(task.id)) continue
    const at = Date.parse(task.createdAt)
    if (!Number.isFinite(at)) throw new Error('任务受理时间损坏，无法统计')
    if (from !== undefined && at < from || to !== undefined && at >= to) continue
    seen.add(task.id)
    result.counts.received++
    if (task.executionKind === 'simulation') { result.counts.simulation++; continue }
    if (task.executionKind !== 'harness' || task.status === 'delivered' && !validDelivery(task)) {
      result.counts.unverified++
      continue
    }
    result.counts.real++
    const dialogue = /^(?:command:|mention:)/.test(task.source)
    const audit = [...new Map(events.filter(e => e.taskId === task.id).map(e => [e.id, e])).values()]
    const manualCount = audit.filter(e => interventions.has(e.kind)).length
    result.counts.interventions += manualCount
    if (task.status === 'cancelled') result.counts.canceled++
    else result.counts[task.status]++
    if (dialogue && ['delivered', 'cancelled'].includes(task.status)) dialogueClosed++
    if (task.status === 'delivered' && manualCount === 0 && dialogue) result.counts.automaticDelivered++
    const worked = task.attempts.some(a => a.role === 'work' && a.childId && a.messageId
      && ['accepted', 'settled'].includes(a.state ?? ''))
    if (worked) {
      result.counts.worked++
      if (audit.some(e => e.kind === 'rejected') || task.reviews.some(r => r.verdict === 'reject')) {
        result.counts.qualityRejected++
      }
    }
  }
  result.rates = {
    automaticDelivery: ratio(result.counts.automaticDelivered, dialogueClosed),
    qualityRejection: ratio(result.counts.qualityRejected, result.counts.worked),
    interventionsPerTask: ratio(result.counts.interventions, result.counts.real),
  }
  return result
}
