import { createHash, randomUUID } from 'node:crypto'
import { flowPolicy } from './flow-policy.ts'
import { posix } from 'node:path'
import type { Artifact, Check, Criterion, CheckSpec, Grade, Phase, Plan, Proposal, Review, Role, Task } from './domain.ts'

export interface AttemptSnapshot {
  taskId: string; revision: number; original: string; source: string; sessionId: string; round: number
  grade?: Grade; required: Role[]; scope: string[]; criteria: Criterion[]; budget?: number
  plan?: Plan; planHash?: string; criteriaVersion: number; roundPlan?: RoundPlan
  version?: string; artifactHash?: string
  usage: { calls: number; commandCalls?: number; steps: number; rejections: number; rejectionBase: number
    maxCalls: number; maxSteps: number; remaining: { calls: number; steps: number }; rootId?: string; taskIds?: string[] }
  acceptance: { id: string; text: string; status: 'todo' | 'pass' | 'fail'; evidence: string[]; reviews: Review[] }[]
  proposals: Proposal[]; negative: Task['negative']; checks: Check[]
  context: {
    scope: string[]; criteria: Criterion[]
    dependencies: { id: string; role: Role; round: number; output: string; artifacts: Artifact[] }[]
    rejections: Review[]; stopReason?: string
  }
}
export interface GroupUsage {
  rootId: string; taskIds: string[]; calls: number; commandCalls?: number; steps: number; rejections: number
}
/** 旧台账没有命令分类时保守计入模型额度，不回算或清零历史。 */
export function modelCalls(usage: { calls: number; commandCalls?: number }) {
  const commands = usage.commandCalls ?? 0
  if (!Number.isSafeInteger(commands) || commands < 0 || commands > usage.calls) throw new Error('命令累计计量无效')
  return usage.calls - commands
}
export interface DefectIdentity { code: string; criteria: string[]; rootCause: string }
export interface NegativeEvidence {
  at: string; round: number; reason: string
  taskId: string; attemptId: string; version: string; artifactHash?: string; criteriaVersion: number
  binding?: 'artifact' | 'workspace-snapshot' | 'before-snapshot' | 'plan'; snapshotHash?: string
  planHash: string; phase?: Phase; code: string; criteria: string[]
  approach: string; rootCause: string; alternative: string; evidence: string[]
  bodyHash: string; fingerprint: string
}
export interface RevisionEvidence {
  fingerprint: string; bodyHash: string; resolution: string
  proposalChange?: {
    previousPlanHash?: string; nextPlanHash?: string; rootCause: string; previous: string; next: string
  }
}
export interface RevisionDecision {
  at: string; taskId: string; actor: 'user' | 'plan'; reason: string; previous: Plan; next: Plan
  previousPlanHash: string; nextPlanHash: string; evidence: RevisionEvidence[]
  calls: number; steps: number; rejections: number; rejectionBase: number; round: number
  assignee?: string; previousAssignee?: string
  criteriaRevision?: CriteriaRevision
}
export interface CheckDependency extends CheckSpec {
  /** 缺少paths表示依赖未知；空数组须由可信调度方明确声明无文件依赖。 */
  paths?: string[]; dependsOn?: string[]; criteria?: string[]; configurationHash?: string
}

export interface CriteriaRevision {
  version: number; at: string; actor: 'user' | 'plan'; reason: string
  previous: Criterion[]; next: Criterion[]; invalidated: string[]
}
export interface RoundPlan {
  id: string; round: number; criteriaVersion: number; scope: string[]; criteria: Criterion[]
  checks: CheckSpec[]; dependencies: string[]; gaps: string[]; reason: string
}
export interface WorkItem {
  id: string; role: '工部尚书' | '户部尚书' | '兵部尚书' | '礼部尚书'
  scope: string[]; criteria: string[]; dependsOn: string[]; goal: string
}
export interface StopRecord {
  category: 'capability' | 'authorization' | 'conflict' | 'budget' | 'quality' | 'planning' | 'interruption' | 'storage' | 'unknown'
  code?: StopCode; phase?: Phase; reason: string; at: string; lastActivity: string
  artifacts: string[]; remaining: { calls: number; steps: number }
  conditions: string[]; actions: string[]
}
export type StopCode = 'capability-unavailable' | 'authorization-required' | 'workspace-conflict'
  | 'budget-exhausted' | 'quality-rejected' | 'plan-contract-invalid' | 'review-contract-invalid' | 'work-contract-invalid' | 'execution-interrupted' | 'storage-failed' | 'execution-unknown'
const stopCategories: Record<StopCode, StopRecord['category']> = {
  'capability-unavailable': 'capability', 'authorization-required': 'authorization', 'workspace-conflict': 'conflict',
  'budget-exhausted': 'budget', 'quality-rejected': 'quality', 'execution-interrupted': 'interruption',
  'storage-failed': 'storage', 'execution-unknown': 'unknown', 'plan-contract-invalid': 'planning', 'work-contract-invalid': 'quality',
  'review-contract-invalid': 'quality',
}
export function stopCode(value: unknown): StopCode | undefined {
  return typeof value === 'string' && Object.hasOwn(stopCategories, value) ? value as StopCode : undefined
}
export interface DeliveryManifest {
  original: string; version: string; hash: string; cwd: string; files: string[]; criteriaVersion: number
  acceptance: { id: string; text: string; version: string; passed: true; evidence: string[] }[]
  risks: string[]; followUps: string[]; commit: { status: 'not-requested' | 'pending' | 'completed' | 'failed'; id?: string }
}
// 对对象键排序，数组仍保留顺序；完整Plan的任何行为字段变化均改变摘要。
function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(v => stable(v)).join(',')}]`
  if (value && typeof value === 'object') return `{${Object.entries(value).filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${JSON.stringify(k)}:${stable(v)}`).join(',')}}`
  return JSON.stringify(value) ?? 'null'
}
function digest(value: unknown) { return createHash('sha256').update(stable(value)).digest('hex') }
export function planFingerprint(plan: Plan): string { return digest(plan) }

/** 主代理在持久派发前调用；快照与context一起使用，不从当前Plan回填历史。 */
export function buildAttemptSnapshot(task: Task, options: {
  version?: string; requireArtifact?: boolean; groupUsage?: GroupUsage
  maxCalls?: number; maxSteps?: number; required?: Role[]
} = {}): AttemptSnapshot {
  const version = options.version ?? task.artifacts.at(-1)?.id
  const artifact = task.artifacts.find(a => a.id === version)
  if (options.requireArtifact && !artifact) throw new Error('快照版本未绑定任务成果')
  const criteriaVersion = task.criteriaVersion ?? 1
  const required: Role[] = options.required ?? [...flowPolicy(task).reviews]
  const maxCalls = task.limits?.maxCalls ?? options.maxCalls ?? 16
  const maxSteps = task.limits?.maxSteps ?? options.maxSteps ?? 80
  if (![task.calls, task.steps, task.rejections, task.rejectionBase ?? 0, maxCalls, maxSteps, criteriaVersion, task.round]
    .every(n => Number.isSafeInteger(n) && n >= 0) || criteriaVersion < 1 || task.round < 1) throw new Error('快照累计预算或版本无效')
  const usage = options.groupUsage ?? task
  if (options.groupUsage && (options.groupUsage.rootId !== (task.lineage?.rootId ?? task.id)
    || !options.groupUsage.taskIds.includes(task.id) || new Set(options.groupUsage.taskIds).size !== options.groupUsage.taskIds.length
    || ![usage.calls, usage.steps, usage.rejections].every(n => Number.isSafeInteger(n) && n >= 0)
    || usage.calls < task.calls || usage.steps < task.steps || usage.rejections < task.rejections))
    throw new Error('关联旨意累计预算来源或计数无效')
  const independent = (r: Review) => {
    const attempt = task.attempts.find(a => a.id === r.attemptId)
    return attempt?.state === 'settled' && !attempt.error && attempt.stopReason === 'completed' && !!attempt.childId
      && task.attempts.every(a => a.id === attempt.id || a.childId !== attempt.childId)
      && attempt.role === r.role
  }
  const reviews = task.reviews.filter(r => r.version === version && (r.criteriaVersion ?? 1) === criteriaVersion && independent(r))
  return structuredClone({
    taskId: task.id, revision: task.revision, original: task.text, source: task.source, sessionId: task.sessionId, round: task.round,
    grade: task.grade, required, scope: task.plan?.scope ?? [], criteria: task.plan?.criteria ?? [], budget: task.plan?.budget,
    plan: task.plan, planHash: task.plan ? planFingerprint(task.plan) : undefined, criteriaVersion,
    roundPlan: task.roundPlans?.findLast(p => p.round === task.round && p.criteriaVersion === criteriaVersion),
    version, artifactHash: artifact?.hash,
    usage: { calls: usage.calls, steps: usage.steps, rejections: usage.rejections, rejectionBase: task.rejectionBase ?? 0,
      ...(usage.commandCalls ? { commandCalls: usage.commandCalls } : {}),
      maxCalls, maxSteps, remaining: { calls: Math.max(0, maxCalls - modelCalls(usage)), steps: Math.max(0, maxSteps - usage.steps) },
      ...(options.groupUsage ? { rootId: options.groupUsage.rootId, taskIds: options.groupUsage.taskIds } : {}) },
    acceptance: (task.plan?.criteria ?? []).map(c => {
      const relevant = reviews.filter(r => required.includes(r.role))
      const evidence = [...new Set(relevant.flatMap(r => r.items.filter(i => i.id === c.id).flatMap(i => i.evidence)))]
      const failed = relevant.some(r => r.verdict === 'reject' || r.items.some(i => i.id === c.id && !i.passed))
      const passed = artifact && required.length > 0 && required.every(role => relevant.some(r => r.role === role
        && r.verdict === 'pass' && r.items.some(i => i.id === c.id && i.passed && i.evidence.some(e => e.trim()))))
      return { ...c, status: failed ? 'fail' as const : passed ? 'pass' as const : 'todo' as const, evidence, reviews: relevant }
    }),
    proposals: task.proposals, negative: task.negative, checks: task.checks,
    context: {
      scope: task.plan?.scope ?? [], criteria: task.plan?.criteria ?? [],
      dependencies: task.attempts.filter(a => a.state === 'settled' && a.endAt && !a.error
        && a.stopReason === 'completed' && a.termination !== 'unknown' && a.output).map(a => ({
        id: a.id, role: a.role, round: a.round, output: a.output!, artifacts: task.artifacts.filter(f => f.attemptId === a.id),
      })),
      rejections: task.reviews.filter(r => r.verdict === 'reject'), stopReason: task.stopReason,
    },
  })
}
export function reviseCriteria(previous: Criterion[], next: Criterion[], reason: string, version: number, actor: string): CriteriaRevision {
  if (!['user', 'plan'].includes(actor) || !reason?.trim() || !next.length
    || next.some(c => !c.id?.trim() || !c.text?.trim()) || new Set(next.map(c => c.id)).size !== next.length
    || !Number.isSafeInteger(version) || version < 1) throw new Error('验收修订必须由用户或调度方提供有效清单和理由')
  return { version: version + 1, at: new Date().toISOString(), actor: actor as 'user' | 'plan', reason: reason.trim(),
    previous: structuredClone(previous), next: structuredClone(next),
    invalidated: previous.filter(c => !next.some(n => n.id === c.id && n.text === c.text)).map(c => c.id) }
}
export function makeRoundPlan(input: Omit<RoundPlan, 'id'> & { id?: string }): RoundPlan {
  if (!Number.isSafeInteger(input.round) || input.round < 1 || input.criteriaVersion < 1
    || !input.reason.trim() || input.gaps.some(id => !input.criteria.some(c => c.id === id))) throw new Error('分轮计划缺少有效轮次或验收差距')
  return structuredClone({ ...input, id: input.id ?? randomUUID() })
}
export function defectFingerprint(reason: string | DefectIdentity) {
  if (typeof reason !== 'string') return digest({ code: reason.code.normalize('NFKC').trim(),
    criteria: [...new Set(reason.criteria)].sort(), rootCause: reason.rootCause.normalize('NFKC').replace(/\s+/g, ' ').trim() })
  const normalized = reason.normalize('NFKC').replace(/[0-9a-f]{8}-[0-9a-f-]{27,}/gi, '<execution>')
    .replace(/\b(?:artifact|attempt|check):[A-Za-z0-9-]+/g, '<evidence>').replace(/\s+/g, ' ').trim()
  return createHash('sha256').update(normalized).digest('hex')
}
export function stopRecord(input: {
  phase?: Phase; reason: string; calls: number; commandCalls?: number; steps: number; maxCalls: number; maxSteps: number
  artifacts: string[]; unknown: boolean; lastActivity?: string; code?: StopCode
}): StopRecord {
  // 精确旧值仅用于兼容已知调用点；任意自由正文不承担恢复授权语义。
  const legacy: Record<string, StopCode> = { '模型不可用': 'capability-unavailable',
    '调用预算已用尽': 'budget-exhausted', '步骤预算已用尽': 'budget-exhausted',
    '停止请求已发出，执行终止待确认': 'execution-unknown' }
  const code = input.code ?? legacy[input.reason] ?? 'execution-unknown'
  if (!Object.hasOwn(stopCategories, code)) throw new Error('停办code无效')
  const category = stopCategories[code]
  const conditions = { capability: '恢复所需模型或执行能力', authorization: '补齐本任务所需明确授权',
    conflict: '核对来源、范围和写入证据', budget: '明确扩容累计预算，保留已用历史',
    quality: '有据调整方案、分工或验收证据', planning: '补齐完整原旨需求及验收映射后重新立项', storage: '恢复存储并核对已保存结果',
    interruption: '确认原执行终止并核对保存成果', unknown: '核对精确执行身份和结果' }
  return { category, code, phase: input.phase, reason: input.reason, at: new Date().toISOString(),
    lastActivity: input.lastActivity ?? new Date().toISOString(), artifacts: [...input.artifacts],
    remaining: { calls: Math.max(0, input.maxCalls - modelCalls(input)), steps: Math.max(0, input.maxSteps - input.steps) },
    conditions: [...new Set([conditions[category], ...(input.unknown ? [conditions.unknown] : []),
      ...(modelCalls(input) >= input.maxCalls || input.steps >= input.maxSteps ? [conditions.budget] : [])])],
    actions: input.unknown || category === 'unknown' ? ['reconcile', 'export']
      : category === 'quality' ? ['revise', 'export'] : category === 'planning' ? ['resume', 'export'] : ['resume', 'revise', 'export'] }
}

export function bindNegativeEvidence(task: Task, input: {
  attemptId: string; version: string; code: string; criteria: string[]; approach: string; reason: string
  rootCause: string; alternative: string; evidence: string[]; phase?: Phase
}): NegativeEvidence {
  const attempt = task.attempts.find(a => a.id === input.attemptId)
  const source = negativeSource(task, input.attemptId, input.version)
  if (!task.plan || !attempt || !source)
    throw new Error('负证据必须绑定本任务精确执行和成果或已保存快照')
  const snapshot = attempt.snapshot as Partial<AttemptSnapshot> | undefined
  if (attempt.round !== task.round && (!snapshot?.plan || !snapshot.planHash || !snapshot.criteriaVersion))
    throw new Error('旧轮负证据缺少完整派发快照，不能回填当前方案')
  const boundPlan = snapshot?.plan ?? task.plan
  const planHash = snapshot?.planHash ?? planFingerprint(boundPlan)
  if (planHash !== planFingerprint(boundPlan)) throw new Error('负证据快照方案摘要不匹配')
  const evidence = knownEvidence(task, input.version)
  evidence.add(`attempt:${attempt.id}`)
  if (source.binding !== 'artifact') evidence.add(`${source.binding === 'plan' ? 'plan' : 'snapshot'}:${source.snapshot.id}`)
  if (![input.code, input.approach, input.reason, input.rootCause, input.alternative].every(v => typeof v === 'string' && v.trim())
    || !input.criteria.length || input.criteria.some(id => !boundPlan.criteria.some(c => c.id === id))
    || !input.evidence.length || input.evidence.some(e => !evidence.has(e)))
    throw new Error('负证据缺少做法、判否、根因、替代或有效证据')
  const bound = { taskId: task.id, attemptId: attempt.id, version: source.snapshot.id, binding: source.binding,
    ...(source.binding === 'artifact' ? { artifactHash: source.snapshot.hash } : { snapshotHash: source.snapshot.hash }),
    round: attempt.round, criteriaVersion: snapshot?.criteriaVersion ?? task.criteriaVersion ?? 1, planHash,
    phase: input.phase ?? task.phase, code: input.code, criteria: [...new Set(input.criteria)].sort(),
    approach: input.approach, reason: input.reason, rootCause: input.rootCause, alternative: input.alternative,
    evidence: [...new Set(input.evidence)] }
  return structuredClone({ ...bound, at: new Date().toISOString(), bodyHash: digest(bound),
    fingerprint: defectFingerprint(bound) })
}
function negativeSource(task: Task, attemptId: string, version: string, binding?: NegativeEvidence['binding']): {
  binding: NonNullable<NegativeEvidence['binding']>; snapshot: Artifact
} | undefined {
  const attempt = task.attempts.find(a => a.id === attemptId)
  if (!attempt) return
  const plan = attempt.snapshot?.plan ?? task.plan
  if (plan && attempt.resultVersion === version
    && version === `plan-${createHash('sha256').update(JSON.stringify(plan)).digest('hex')}`
    && (!binding || binding === 'plan')) return { binding: 'plan',
      snapshot: { id: version, attemptId, hash: planFingerprint(plan), files: [], diff: '' } }
  const artifact = task.artifacts.find(a => a.id === version && (a.attemptId === attemptId || attempt.resultVersion === a.id))
  if (artifact && (!binding || binding === 'artifact')) return { binding: 'artifact', snapshot: artifact }
  const workspace = task.workspaceSnapshot
  if (workspace?.id === version && workspace.attemptId === attemptId && (!binding || binding === 'workspace-snapshot'))
    return { binding: 'workspace-snapshot', snapshot: workspace }
  // 开工基线的capture尚无attemptId；归属由该精确attempt持久保存的beforeSnapshot建立。
  if (attempt.beforeSnapshot?.id === version && (!binding || binding === 'before-snapshot'))
    return { binding: 'before-snapshot', snapshot: attempt.beforeSnapshot }
}
function knownEvidence(task: Pick<Task, 'artifacts' | 'attempts' | 'checks' | 'reviews'>, version: string): Set<string> {
  return new Set([
    ...task.artifacts.filter(a => a.id === version).map(a => `artifact:${a.id}`),
    ...task.checks.filter(c => c.version === version).map(c => `check:${c.id}`),
    ...task.attempts.filter(a => a.resultVersion === version || task.artifacts.some(f => f.id === version && f.attemptId === a.id))
      .map(a => `attempt:${a.id}`),
    ...task.reviews.filter(r => r.version === version).map(r => `review:${r.attemptId}`),
  ])
}

/** 主代理裁变前验证；只返回裁决，不清空Task历史或执行预算。 */
export function makeRevisionDecision(task: Task, input: {
  actor: 'user' | 'plan'; reason: string; next: Plan; negative: NegativeEvidence[]; evidence: RevisionEvidence[]
  assignee?: string; previousAssignee?: string
  criteriaRevision?: CriteriaRevision
}): RevisionDecision {
  if (task.status !== 'stopped' || !task.plan || task.activeAttempt || task.activeValidation || task.activeDelivery
    || task.compensationBlock || task.compensation && task.compensation.state !== 'completed') throw new Error('裁变须先确认停办且无在途执行或补偿')
  if (!['user', 'plan'].includes(input.actor) || !input.reason.trim()) throw new Error('裁变须调度方或用户明确批准')
  const correction = input.actor === 'plan' && task.criteriaOwner === 'plan' && input.criteriaRevision
    && input.criteriaRevision.actor === 'plan'
    && stable(input.criteriaRevision.previous) === stable(task.plan.criteria)
    && stable(input.criteriaRevision.next) === stable(input.next.criteria)
    && input.criteriaRevision.version === (task.criteriaVersion ?? 1) + 1
    && input.next.acceptance?.criteriaVersion === input.criteriaRevision.version
    && stable(input.next.acceptance?.requirements) === stable(task.plan.acceptance?.requirements)
    && input.next.acceptance?.original === task.plan.acceptance?.original
    && stable(input.next.criteria.map(({ text: _text, ...mapping }) => mapping))
      === stable(task.plan.criteria.map(({ text: _text, ...mapping }) => mapping))
  if (input.next.kind !== task.plan.kind || !correction && stable(input.next.criteria) !== stable(task.plan.criteria)) throw new Error('裁变不得改变类型或验收清单')
  const strategy = (p: Plan) => ({ scope: p.scope, checks: p.checks,
    workItems: p.workItems?.map(({ goal: _goal, ...assignment }) => assignment) })
  const changedAssignee = !!input.assignee?.trim() && !!task.preferredRole?.trim()
    && input.previousAssignee === task.preferredRole && input.assignee !== input.previousAssignee
  const proposalOnly = stable(strategy(task.plan)) === stable(strategy(input.next)) && !changedAssignee
  if (proposalOnly && task.plan.proposal?.changes === input.next.proposal?.changes)
    throw new Error('裁变须实质换方案或换人，不得机械重置')
  const planHash = planFingerprint(task.plan)
  const nextPlanHash = planFingerprint(input.next)
  const current = (n: Partial<NegativeEvidence>) => n.planHash === planHash
    && n.criteriaVersion === (task.criteriaVersion ?? 1)
  // 正式入口传入完整历史；只裁决当前合同，但不得通过传入子集漏掉当前存档。
  const negatives = input.negative.filter(current)
  const evidenceKey = (e: RevisionEvidence) => stable([e.fingerprint, e.bodyHash])
  if (!negatives.length || !input.evidence.length || negatives.some(n => !input.evidence.some(e => e.fingerprint === n.fingerprint
    && e.bodyHash === n.bodyHash && e.resolution.trim())) || input.evidence.some(e => !negatives.some(n =>
    n.fingerprint === e.fingerprint && n.bodyHash === e.bodyHash))
    || new Set(input.evidence.map(evidenceKey)).size !== input.evidence.length)
    throw new Error('裁变须逐项绑定当前负证据并给出根因解决依据')
  for (const negative of negatives) {
    const { at: _at, bodyHash, fingerprint, ...body } = negative
    const source = negativeSource(task, negative.attemptId, negative.version, negative.binding ?? 'artifact')
    if (negative.taskId !== task.id || bodyHash !== digest(body) || fingerprint !== defectFingerprint(negative)
      || !task.attempts.some(a => a.id === negative.attemptId && a.round === negative.round)
      || !source || source.snapshot.hash !== (source.binding === 'artifact' ? negative.artifactHash : negative.snapshotHash))
      throw new Error('裁变负证据绑定或原文摘要不匹配')
  }
  const stored = task.negative as Partial<NegativeEvidence>[]
  if (negatives.some(n => !stored.some(s => digest(s) === digest(n)))
    || stored.some(n => !n.planHash || current(n) && !negatives.some(s => digest(s) === digest(n))))
    throw new Error('裁变负证据须已存档且不得遗漏当前失败依据')
  if (input.evidence.some(e => e.proposalChange
    && (e.proposalChange.previousPlanHash !== undefined && e.proposalChange.previousPlanHash !== planHash
      || e.proposalChange.nextPlanHash !== undefined && e.proposalChange.nextPlanHash !== nextPlanHash)))
    throw new Error('裁变方案正文的新旧方案摘要不匹配')
  if (proposalOnly) {
    // 正文不同不是授权：须逐缺陷声明精确实现差异和根因，不能推断自然语言语义等价。
    const normalize = (text: string) => text.normalize('NFKC').replace(/\s+/g, '')
    const previous = task.plan.proposal?.changes, next = input.next.proposal?.changes
    for (const negative of negatives) {
      const evidence = input.evidence.find(e => e.fingerprint === negative.fingerprint && e.bodyHash === negative.bodyHash)!
      const change = evidence.proposalChange
      if (!previous || !next || !change || change.rootCause !== negative.rootCause
        || typeof change.previous !== 'string' || typeof change.next !== 'string'
        || !change.previous.trim() || !change.next.trim()
        || normalize(change.previous) === normalize(change.next)
        || !previous.includes(change.previous) || !next.includes(change.next)
        || !evidence.resolution.includes(change.rootCause)
        || !evidence.resolution.includes(change.previous) || !evidence.resolution.includes(change.next))
        throw new Error('裁变方案正文须逐缺陷绑定新旧方案、实现差异及根因解决依据，不得仅换措辞')
    }
  }
  return structuredClone({ at: new Date().toISOString(), taskId: task.id, actor: input.actor, reason: input.reason.trim(),
    previous: task.plan, next: input.next, previousPlanHash: planHash, nextPlanHash,
    evidence: input.evidence.map(e => e.proposalChange ? { ...e, proposalChange: {
      ...e.proposalChange, previousPlanHash: planHash, nextPlanHash,
    } } : e), calls: task.calls, steps: task.steps, rejections: task.rejections,
    rejectionBase: task.rejections, round: task.round + 1, assignee: input.assignee, previousAssignee: input.previousAssignee,
    ...(correction ? { criteriaRevision: input.criteriaRevision } : {}) })
}

/** 只重绑显式不受变更影响的检查；主代理须持久化sourceVersion，不改写原检查日志。 */
export function invalidateChecks(input: {
  specs: CheckDependency[]; previousSpecs?: CheckDependency[]; checks: Check[]
  fromVersion: string; toVersion: string; changedPaths: string[]; invalidatedCriteria?: string[]
}): { invalidated: string[]; pending: CheckSpec[]; reusable: { check: Check; sourceVersion: string }[] } {
  if (!input.fromVersion.trim() || !input.toVersion.trim() || new Set(input.specs.map(s => s.id)).size !== input.specs.length)
    throw new Error('检查失效缺少有效版本或标识重复')
  const invalid = new Set<string>(), visiting = new Set<string>(), visited = new Set<string>()
  const visit = (id: string) => {
    if (visiting.has(id)) throw new Error('检查依赖循环')
    if (visited.has(id)) return
    const spec = input.specs.find(s => s.id === id)
    if (!spec) throw new Error('检查依赖不存在')
    visiting.add(id); spec.dependsOn?.forEach(visit); visiting.delete(id); visited.add(id)
  }
  input.specs.forEach(s => visit(s.id))
  // 合同采用仓库相对POSIX路径；不猜测glob、绝对路径、平台分隔符和上跳的读依赖。
  const knownPath = (p: string) => !!p && !posix.isAbsolute(p) && !/[\\*?[\]{}:\0]/.test(p)
    && p !== '.' && p !== '..' && !p.startsWith('../') && posix.normalize(p) === p
  const intersects = (a: string, b: string) => a === b || a.endsWith('/') && b.startsWith(a) || b.endsWith('/') && a.startsWith(b)
  const candidates = new Map<string, Check[]>()
  for (const spec of input.specs) {
    const previous = input.previousSpecs?.find(s => s.id === spec.id)
    const good = input.checks.filter(c => c.id === spec.id && c.version === input.fromVersion
      && c.command === spec.command && stable(c.args) === stable(spec.args) && c.exitCode === 0 && !c.interrupted
      && c.configurationHash === spec.configurationHash)
    // 两种purpose独立留证；同purpose取最后一条，失败不得被更早pass掩盖。
    const latest = input.checks.filter(c => c.id === spec.id && c.version === input.fromVersion)
      .filter((c, i, all) => !all.slice(i + 1).some(n => n.purpose === c.purpose))
    candidates.set(spec.id, latest.filter(c => good.includes(c)))
    if (spec.paths === undefined || spec.paths.some(p => !knownPath(p)) || input.changedPaths.some(p => !knownPath(p))
      || !spec.configurationHash || latest.length === 0 || latest.some(c => !good.includes(c))
      || input.previousSpecs && (!previous || stable(previous) !== stable(spec))
      || spec.paths.some(p => input.changedPaths.some(changed => intersects(p, changed)))
      || (input.invalidatedCriteria?.length && (spec.criteria === undefined
        || spec.criteria.some(id => input.invalidatedCriteria!.includes(id))))) invalid.add(spec.id)
  }
  let size = -1
  while (size !== invalid.size) {
    size = invalid.size
    for (const spec of input.specs) if (spec.dependsOn?.some(id => invalid.has(id))) invalid.add(spec.id)
  }
  return structuredClone({ invalidated: input.specs.filter(s => invalid.has(s.id)).map(s => s.id),
    pending: input.specs.filter(s => invalid.has(s.id)).map(({ id, command, args }) => ({ id, command, args })),
    reusable: input.specs.filter(s => !invalid.has(s.id)).flatMap(s => candidates.get(s.id)!.map(check => ({
      check: { ...check, version: input.toVersion }, sourceVersion: input.fromVersion,
    }))) })
}
export function parseWorkItems(value: unknown, scope: string[], criteria: Criterion[]): WorkItem[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || !value.length || value.length > 24) throw new Error('子任务须为非空有界数组')
  const allowed = (p: string) => scope.some(s => p === s || s.endsWith('/') && p.startsWith(s))
  const items = value.map(v => {
    const x = v as WorkItem
    if (!x || typeof x.id !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(x.id)
      || !['工部尚书', '户部尚书', '兵部尚书', '礼部尚书'].includes(x.role)
      || typeof x.goal !== 'string' || !x.goal.trim() || !Array.isArray(x.scope) || !x.scope.length
      || x.scope.some(s => typeof s !== 'string' || !allowed(s))
      || !Array.isArray(x.criteria) || !x.criteria.length || x.criteria.some(id => !criteria.some(c => c.id === id))
      || !Array.isArray(x.dependsOn) || x.dependsOn.some(id => typeof id !== 'string')) throw new Error('子任务范围、验收或分工无效')
    return structuredClone(x)
  })
  if (new Set(items.map(i => i.id)).size !== items.length) throw new Error('子任务标识重复')
  const visiting = new Set<string>(), visited = new Set<string>()
  const visit = (id: string) => {
    if (visiting.has(id)) throw new Error('子任务依赖循环')
    if (visited.has(id)) return
    const item = items.find(i => i.id === id)
    if (!item) throw new Error('子任务依赖不存在')
    visiting.add(id); item.dependsOn.forEach(visit); visiting.delete(id); visited.add(id)
  }
  items.forEach(i => visit(i.id))
  if (criteria.some(c => !items.some(i => i.criteria.includes(c.id)))) throw new Error('子任务未覆盖验收清单')
  return items
}
export function affectedWorkItems(items: WorkItem[], gaps: string[]) {
  const affected = new Set(items.filter(i => i.criteria.some(c => gaps.includes(c))).map(i => i.id))
  let previous = -1
  while (affected.size !== previous) {
    previous = affected.size
    for (const item of items) if (item.dependsOn.some(id => affected.has(id))) affected.add(item.id)
  }
  return [...affected]
}
export function deliveryManifest(input: {
  original: string; version: string; hash: string; cwd: string; files: string[]; criteriaVersion: number
  criteria: Criterion[]; items: Review['items']; risks: string[]; followUps: string[]
  evidence?: {
    checks?: Check[]; reviews?: Review[]
    observations?: import('./acceptance.ts').Observation[]
    findings?: { version: string; source: string; risk?: string; followUp?: string }[]
  }
}): DeliveryManifest {
  if (!input.version.trim() || !input.hash.trim() || !Number.isSafeInteger(input.criteriaVersion) || input.criteriaVersion < 1)
    throw new Error('交付版本或摘要无效')
  if (!input.criteria.length || new Set(input.criteria.map(c => c.id)).size !== input.criteria.length
    || input.criteria.some(c => !input.items.some(i => i.id === c.id && i.passed && i.evidence.some(e => e.trim()))
      || input.items.some(i => i.id === c.id && !i.passed)))
    throw new Error('交付清单缺少逐项验收证据')
  const checks = input.evidence?.checks?.filter(c => c.version === input.version) ?? []
  const reviews = input.evidence?.reviews?.filter(r => r.version === input.version
    && (r.criteriaVersion ?? 1) === input.criteriaVersion) ?? []
  const observations = input.evidence?.observations?.filter(o => o.version === input.version && o.passed
    && reviews.some(r => r.attemptId === o.attemptId && r.verdict === 'pass')) ?? []
  const sources = new Set([`artifact:${input.version}`, ...checks.map(c => `check:${c.id}`), ...reviews.map(r => `review:${r.attemptId}`),
    ...observations.map(o => `observation:${o.id}`)])
  if (input.evidence && input.items.some(i => i.passed && i.evidence.some(e => !sources.has(e)
    || checks.some(c => e === `check:${c.id}` && (c.exitCode !== 0 || c.interrupted))
    || reviews.some(r => e === `review:${r.attemptId}` && r.verdict !== 'pass'))))
    throw new Error('交付验收引用未知或失败证据')
  const findings = input.evidence?.findings?.filter(f => f.version === input.version && sources.has(f.source)) ?? []
  const failed = checks.filter(c => c.exitCode !== 0 || c.interrupted)
  const risks = [...input.risks, ...reviews.flatMap(r => r.limitations ?? []),
    ...failed.map(c => `检查 ${c.id} 未通过：${c.interrupted ?? `exit=${c.exitCode}`}`), ...findings.flatMap(f => f.risk ? [f.risk] : [])]
  const followUps = [...input.followUps, ...failed.map(c => `补齐检查 ${c.id} 的通过证据`), ...findings.flatMap(f => f.followUp ? [f.followUp] : [])]
  return { original: input.original, version: input.version, hash: input.hash, cwd: input.cwd, files: [...input.files],
    criteriaVersion: input.criteriaVersion, acceptance: input.criteria.map(c => ({
      ...c, version: input.version, passed: true, evidence: [...new Set(input.items.filter(i => i.id === c.id).flatMap(i => i.evidence))],
    })), risks: [...new Set(risks.filter(r => r.trim()))], followUps: [...new Set(followUps.filter(f => f.trim()))], commit: { status: 'not-requested' } }
}
