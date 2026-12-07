import { isAbsolute, posix, win32 } from 'node:path'
import { parseWorkItems } from './governance.ts'
import { validateAcceptanceContract } from './acceptance.ts'
import type { AcceptanceContract, Observation, ObservationSpec } from './acceptance.ts'

export type Grade = 'S0' | 'S1' | 'M' | 'L' | 'XL'
const gradeLevels: readonly Grade[] = ['S0', 'S1', 'M', 'L', 'XL']
export function parseRequestedGrade(value: unknown): Grade | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || !gradeLevels.includes(value as Grade)) throw new Error('下旨品级须为 S0、S1、M、L 或 XL')
  return value as Grade
}
export type Role = 'plan' | 'work' | 'review' | 'gate' | 'answer' | 'research' | 'audit' | 'knowledge'
export type Status = 'queued' | 'running' | 'stopped' | 'delivered' | 'cancelled'
/** verify 仅兼容旧台账；新施工成果直接进入 review。 */
export type Phase = 'plan' | 'answer' | 'work' | 'verify' | 'review' | 'gate' | 'report'
export type Risk = 'none' | 'environment' | 'production' | 'irreversible'
export interface Factors { files?: number; domains?: number; risk?: Risk; parallel?: boolean }
// 可选字段仅供读取历史台账；parsePlan 和交付门始终要求显式映射。
export interface Criterion {
  id: string; text: string
  requirementIds?: string[]; checkIds?: string[]; observationIds?: string[]
}
export interface CheckSpec { id: string; command: string; args: string[] }
export interface Plan {
  kind: 'answer' | 'change'
  factors: Factors
  scope: string[]
  criteria: Criterion[]
  checks: CheckSpec[]
  acceptance?: AcceptanceContract
  observations?: ObservationSpec[]
  research?: { urls: string[]; question: string }
  proposal?: { changes: string; verification: string; done: string }
  budget?: number
  workItems?: import('./governance.ts').WorkItem[]
}
/** 工部开工前先回【施工方案】：要做什么、如何验证、done 的定义。 */
export interface Proposal { at: string; round: number; body: string; attemptId?: string; version?: string }
/** 负证据：试过且被判否的做法，只追加，派单与评审前先查。 */
export interface Negative { at: string; round: number; reason: string }
export interface Review {
  criteriaVersion?: number
  role: Role
  attemptId: string
  version: string
  verdict: 'pass' | 'reject'
  body: string
  items: { id: string; passed: boolean; evidence: string[] }[]
  reasons: string[]
  limitations?: string[]
  intent?: Plan['kind']
  coversOriginal?: boolean
}
export interface Artifact {
  id: string
  hash: string
  attemptId: string
  files: { path: string; content: string | null; mode?: number | null }[]
  diff: string
  answer?: string
}
export interface Check extends CheckSpec {
  version: string; output: string; exitCode: number; at: string
  purpose?: 'execution' | 'review'
  isolation?: { backend: 'macos-seatbelt' | 'oci'; cwd: string; inputHash: string }
  interrupted?: 'cancelled' | 'timeout' | 'output-limit' | 'start-failed'
  configurationHash?: string
  reusedFrom?: string
  sourceVersion?: string
  dependencyHash?: string
  currentInputs?: import('./check-reuse.ts').CheckInputs
}
export interface Attempt {
  /** 由执行器在派单前声明；历史执行没有该字段，继续使用原 schema。 */
  outputContract?: 'draft-v1'
  planRevision?: boolean
  revisionContext?: { criteriaOwner?: 'user' | 'plan'; negative: import('./governance.ts').NegativeEvidence[] }
  /** 模型原始结构化回报；structured 可保存宿主绑定后的严格合同。 */
  modelOutput?: unknown
  modelDraft?: unknown
  modelIssues?: { path: string; detail: string }[]
  correctionOnly?: boolean
  correctionFor?: string
  selfChecks?: Check[]
  researchSources?: import('./research.ts').ResearchSource[]
  roleConfig?: import('./role-config.ts').RoleConfig
  id: string; role: Role; round: number; input: string; startAt: string; cwd?: string
  endAt?: string; childId?: string; messageId?: string; output?: string; structured?: unknown; error?: string
  stopReason?: string; diagnostic?: string
  resultVersion?: string
  consumed?: boolean
  beforeSnapshot?: Artifact
  state?: 'reserved' | 'accepted' | 'settled' | 'unknown'
  termination?: 'confirmed' | 'unknown'
  snapshot?: import('./governance.ts').AttemptSnapshot
  context?: {
    scope: string[]; criteria: Criterion[]
    dependencies: { id: string; role: Role; round: number; output: string; artifacts: Artifact[] }[]
    rejections: Review[]; stopReason?: string
  }
}
export interface Task {
  executionRetries?: number
  id: string; revision: number; source: string; sessionId: string; text: string; cwd?: string
  attachments?: readonly import('./attachments.ts').AttachmentEvidence[]
  preferredRole?: string; status: Status; createdAt: string; stopReason?: string
  archived: boolean; grade?: Grade; plan?: Plan; rootId?: string
  /** 下旨时指定的修改品级下限，受理后不可人工修改。 */
  requestedGrade?: Grade
  /** 历史人工升级记录的审方起点；仅兼容旧台账。 */
  reviewFloor?: number
  /** 可信执行器声明，受理参数与模型正文均不能指定。 */
  executionKind?: 'harness' | 'simulation'
  rootState?: 'reserved' | 'ready' | 'unknown'
  phase?: Phase
  lineage?: { rootId: string; parentId?: string; fingerprint: string }
  research?: { round: number; attemptId: string; output: string; structured: unknown }
  audit?: { round: number; attemptId: string; version: string; output: string }
  observations?: Observation[]
  workspaceSnapshot?: Artifact
  workspaceAttributed?: boolean
  attributionHash?: string
  budgetBaseline?: Artifact
  workBaseline?: Artifact
  remaining?: string[]
  workspaceToken?: string
  workspaceWait?: { taskId: string; token: string; source: string; at: string }
  workspaceLease?: import('./workspace.ts').WorkspaceLease
  workspace?: import('./workspace.ts').TaskWorkspace
  activeValidation?: { cwd: string; pid?: number; state: 'reserved' | 'running'
    singleProcess?: import('./isolation.ts').SingleProcessIdentity
    container?: { runtime: import('./container.ts').ContainerRuntime; reference: import('./container.ts').ContainerReference } }
  writes?: WriteRecord[]
  rejectionBase?: number
  planChanges?: { at: string; reason: string; previous: Plan; next: Plan }[]
  criteriaVersion?: number
  criteriaRevisions?: import('./governance.ts').CriteriaRevision[]
  criteriaOwner?: 'user' | 'plan'
  needsPlanApproval?: boolean
  roundPlans?: import('./governance.ts').RoundPlan[]
  stop?: import('./governance.ts').StopRecord
  circuit?: { fingerprint: string; repetitions: number; tripped: boolean }
  preApproval?: { planHash: string; attemptId: string; review: Review }
  workItemsDone?: { id: string; attemptId: string; hash: string; round: number }[]
  replay?: { round: number; status: string; citations: unknown[] }
  probes?: Check[]
  pendingCriteria?: string[]
  planRejected?: boolean
  planReviews?: Review[]
  roundBaseline?: Artifact
  notification?: { key: string; state: 'pending' | 'sent' | 'observed'; at: string
    attempts?: number; lastError?: string; nextAt?: string; receipt?: string }
  externalDelivery?: import('./delivery.ts').ExternalDeliveryManifest
  externalRequest?: import('./delivery.ts').DeliveryRequest & { version: string }
  activeDelivery?: { version: string; hash: string }
  compensation?: import('./compensation.ts').CompensationRun
  compensationBlock?: { attemptId: string; workspaceToken?: string; writesHash: string; error: string; at: string }
  compensations?: import('./compensation.ts').CompensationRun[]
  cancellation?: { attemptId: string; at: string }
  limits?: { maxCalls: number; maxSteps: number }
  round: number; calls: number; commandCalls?: number; steps: number; rejections: number; activeAttempt?: string
  attempts: Attempt[]; artifacts: Artifact[]; checks: Check[]; reviews: Review[]
  proposals: Proposal[]; negative: Negative[]
  delivery?: { version: string; report: string; at: string; manifest?: import('./governance.ts').DeliveryManifest }
}
export interface Intake { source: string; sessionId: string; text: string; cwd?: string; preferredRole?: string; relatedTaskId?: string; plan?: Plan
  requestedGrade?: Grade
  attachments?: readonly import('./attachments.ts').AttachmentEvidence[] }
export interface WriteRecord {
  id: string; attemptId: string; path: string; at: string
  beforeHash: string | null; afterHash: string; state: 'intended' | 'written' | 'unknown'
  beforeContent?: string | null
  beforeMode?: number
  /** 可信文件工具成功末态；删除为 null，旧记录缺失不得推测。 */
  afterMode?: number | null
}

// 百官名册：流程节点上的角色只能取自这张表，界面不会出现名册外的官衔。
export const officialNames = [
  '中书令', '门下侍中', '尚书令', '工部尚书', '刑部尚书', '户部尚书',
  '兵部尚书', '礼部尚书', '吏部尚书', '太史令', '御史台', '翰林学士',
]
export const roleNames: Record<Role, string> = {
  plan: '中书令', work: '工部尚书', review: '刑部尚书', gate: '门下侍中', answer: '中书令',
  research: '翰林学士', audit: '御史台', knowledge: '太史令',
}
export const statusNames: Record<Status, string> = {
  queued: '待奉行', running: '奉旨办理', stopped: '已停办', delivered: '已交旨', cancelled: '已撤旨',
}

const risks: Risk[] = ['none', 'environment', 'production', 'irreversible']
export interface RiskFact { path: string; risk: Risk; reason: string }
export function scopeRisk(scope: string[]): RiskFact[] {
  return scope.flatMap<RiskFact>(path => {
    const normalized = posix.normalize(path).normalize('NFKC').toLowerCase()
    const parts = normalized.split('/')
    const base = posix.basename(normalized)
    if (parts.some(p => /^(?:infra|infrastructure|terraform|deploy|deployment|deployments|k8s|kubernetes|production|prod)$/.test(p))
      || normalized === '.github' || normalized === '.github/' || normalized.startsWith('.github/workflows')
      || /\.tf(?:vars)?$/.test(base) || /^(?:\.env\.(?:production|prod)|\.cnb\.ya?ml|\.gitlab-ci\.ya?ml|deploy(?:[.-].+)?)$/.test(base)) {
      return [{ path, risk: 'environment' as const, reason: '部署配置文件；编辑文件不等于执行生产操作' }]
    }
    if (parts.some(p => /^(?:config|configs|configuration|\.github|\.vscode|\.devcontainer)$/.test(p))
      || /^(?:package(?:-lock)?\.json|npm-shrinkwrap\.json|(?:pnpm-lock|yarn)\.(?:yaml|lock)|tsconfig(?:\..+)?\.json|\.env(?:\..+)?|\.npmrc|\.node-version|\.nvmrc|dockerfile(?:\..+)?|compose\.ya?ml|docker-compose(?:\..+)?\.ya?ml|pyproject\.toml|uv\.lock|requirements(?:\..+)?\.txt|go\.(?:mod|sum)|cargo\.(?:toml|lock))$/.test(base)
      || /^(?:(?:vite|webpack|rollup|eslint|babel|postcss|tailwind)\.config\.[a-z]+|\.yarnrc(?:\.ya?ml)?|cordis\.patch\.ya?ml)$/.test(base)) {
      return [{ path, risk: 'environment' as const, reason: '依赖、构建或运行环境配置路径' }]
    }
    return []
  })
}
export function planFactors(f: Factors, scope: string[]): Factors {
  const facts = scopeRisk(scope)
  const inferred = facts.reduce((level, fact) => Math.max(level, risks.indexOf(fact.risk)), 0)
  const result = { ...f }
  if (inferred > 0 && (f.risk === undefined || risks.indexOf(f.risk) < inferred)) result.risk = risks[inferred]!
  const count = new Set(scope.map(p => posix.normalize(p))).size
  if (f.files !== undefined || count > 0) result.files = Math.max(f.files ?? 4, count)
  // 目录清单不是文件总数；未知规模仍须保持 M 下限。
  if (scope.some(p => !posix.extname(p) && p !== 'Dockerfile')) result.files = Math.max(result.files ?? 0, 4)
  return result
}
export function grade(f: Factors, scope: string[] = []): Grade {
  if (!f || typeof f !== 'object' || Array.isArray(f)
    || ['files', 'domains'].some(key => {
      const n = f[key as 'files' | 'domains']
      return n !== undefined && (!Number.isSafeInteger(n) || n < 0)
    }) || f.risk !== undefined && (typeof f.risk !== 'string' || !risks.includes(f.risk))
    || f.parallel !== undefined && typeof f.parallel !== 'boolean') return 'XL'
  const effective = planFactors(f, scope)
  const levels = [
    effective.files === undefined ? 2 : effective.files <= 1 ? 0 : effective.files <= 3 ? 1 : effective.files <= 10 ? 2 : effective.files <= 30 ? 3 : 4,
    effective.domains === undefined ? 2 : effective.domains <= 1 ? 0 : effective.domains <= 2 ? 2 : effective.domains <= 4 ? 3 : 4,
    effective.risk === undefined ? 2 : ({ none: 0, environment: 2, production: 3, irreversible: 4 }[effective.risk]),
    effective.parallel === undefined ? 2 : effective.parallel ? 3 : 0,
  ]
  return (['S0', 'S1', 'M', 'L', 'XL'] as const)[Math.max(...levels)]
}

export function initialGrade(plan: Plan, requestedGrade?: Grade): Grade {
  const actual = grade(plan.factors, plan.scope)
  const requested = parseRequestedGrade(requestedGrade)
  return plan.kind === 'answer' || !requested ? actual
    : gradeLevels[Math.max(gradeLevels.indexOf(actual), gradeLevels.indexOf(requested))]!
}

export function assertPlanProposal(plan: Plan, actualGrade: Grade = grade(plan.factors, plan.scope)): void {
  const needsProposal = ['L', 'XL'].includes(actualGrade)
  const proposal = plan.proposal
  if ((needsProposal || proposal !== undefined) && (!proposal || typeof proposal !== 'object' || Array.isArray(proposal)
    || !text(proposal.changes) || !text(proposal.verification) || !text(proposal.done))) {
    throw new Error('L/XL 开工必须有前置结构化方案：changes、verification、done 均需非空正文')
  }
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('结构化正文缺失')
  return value as Record<string, unknown>
}
function text(value: unknown): value is string { return typeof value === 'string' && value.trim().length > 0 }
/** 不把空格当成散文：macOS 常见带空格的文件名。 */
const prose = /[，。；：、！？【】「」『』《》…]/
export interface PlanOptions { original?: string }
export function parsePlan(value: unknown, options: PlanOptions = {}): Plan {
  const p = record(value)
  if (typeof p.kind !== 'string' || !['answer', 'change'].includes(p.kind) || !Array.isArray(p.criteria) || !p.criteria.length) {
    throw new Error('计划必须含任务类型（kind）和分条验收（criteria）')
  }
  if (!Array.isArray(p.scope) || p.scope.some(s => !text(s) || isAbsolute(s) || win32.isAbsolute(s) || s.split(/[\\/]/).some((part: string) => part === '..' || part === '.git') || s.includes('\\'))) {
    throw new Error('计划范围必须是工作区内相对路径，例如 ["weather.html"] 或 ["src/ui/"]')
  }
  const written = (p.scope as string[]).find(s => prose.test(s) || (/\s/.test(s) && !/\/$|\.[a-zA-Z0-9_-]+$/.test(s)))
  if (written) throw new Error(`计划范围只能写文件或目录路径，不能写说明文字：「${written.slice(0, 30)}」`)
  const criteria = p.criteria.map(v => {
    const c = record(v)
    if (!text(c.id) || !text(c.text)) throw new Error('计划验收条目无效：每条需 id 与 text')
    return { id: c.id, text: c.text,
      requirementIds: c.requirementIds as string[], checkIds: c.checkIds as string[], observationIds: c.observationIds as string[] }
  })
  if (new Set(criteria.map(c => c.id)).size !== criteria.length) throw new Error('计划验收标识重复')
  if (!Array.isArray(p.checks)) throw new Error('计划验证命令缺失：checks 必须是数组')
  const checks = p.checks.map(v => {
    const c = record(v)
    if (!text(c.id) || !text(c.command) || !Array.isArray(c.args) || c.args.some(a => typeof a !== 'string')) {
      throw new Error('计划验证命令无效：每条需 id、command 与 args')
    }
    return { id: c.id, command: c.command, args: c.args as string[] }
  })
  if (new Set(checks.map(c => c.id)).size !== checks.length) throw new Error('计划验证标识重复')
  if (p.kind === 'change' && !(p.scope as string[]).length) {
    throw new Error('修改计划缺少改动范围：scope 必须是产物路径清单，不能为空')
  }
  if (p.kind === 'change' && !checks.length) {
    throw new Error('修改计划缺少实际验证：checks 必须给出与验收对应的验证命令，不能留空')
  }
  if (p.budget !== undefined && (!Number.isSafeInteger(p.budget) || (p.budget as number) < 1)) {
    throw new Error('编辑预算 budget 必须是正整数（本轮最多改几个文件）')
  }
  const factors = record(p.factors)
  for (const key of ['files', 'domains']) {
    const value = factors[key]
    if (value !== undefined && (!Number.isSafeInteger(value) || (value as number) < 0)) {
      throw new Error(`判级因素 ${key} 必须是非负整数`)
    }
  }
  if (factors.parallel !== undefined && typeof factors.parallel !== 'boolean') {
    throw new Error('判级因素 parallel 必须是布尔值')
  }
  if (factors.risk !== undefined && (typeof factors.risk !== 'string' || !risks.includes(factors.risk as Risk))) {
    throw new Error('判级因素 risk 不在支持的风险级别内')
  }
  if (p.observations !== undefined && !Array.isArray(p.observations)) throw new Error('计划观察必须是数组')
  const observations = (p.observations as unknown[] | undefined ?? []).map(v => {
    const o = record(v)
    if (!text(o.id) || !text(o.text)) throw new Error('计划观察需 id 与 text')
    return { id: o.id, text: o.text }
  })
  const acceptance = validateAcceptanceContract({ acceptance: p.acceptance, criteria, checks, observations, original: options.original })
  let research: Plan['research']
  if (p.research !== undefined) {
    const r = record(p.research)
    if (!text(r.question) || !Array.isArray(r.urls) || r.urls.length < 1 || r.urls.length > 5
      || r.urls.some(value => !text(value))) throw new Error('研究配置需一到五个 HTTPS 来源和非空 question')
    const normalized = (r.urls as string[]).map(value => {
      try {
        const url = new URL(value)
        if (value.trim() !== value || /[\s\\]/.test(value) || !value.startsWith('https://')
          || url.protocol !== 'https:' || !url.hostname || url.username || url.password || url.hash) throw new Error('url')
        return url.href
      } catch { throw new Error('研究来源必须为无凭据、无片段的 HTTPS URL') }
    })
    if (new Set(normalized).size !== normalized.length) throw new Error('研究来源 URL 不能重复')
    research = { urls: [...r.urls] as string[], question: r.question }
  }
  let proposal: Plan['proposal']
  if (p.proposal !== undefined) {
    if (!p.proposal || typeof p.proposal !== 'object' || Array.isArray(p.proposal)) throw new Error('前置方案必须是结构化正文')
    const v = p.proposal as Record<string, unknown>
    if (!text(v.changes) || !text(v.verification) || !text(v.done)) throw new Error('前置方案需 changes、verification、done')
    proposal = { changes: v.changes, verification: v.verification, done: v.done }
  }
  const plan: Plan = {
    kind: p.kind as Plan['kind'], factors: planFactors(factors as Factors, p.scope as string[]), criteria, scope: p.scope as string[], checks,
    acceptance, observations,
    ...(p.budget === undefined ? {} : { budget: p.budget as number }),
    ...(p.workItems === undefined ? {} : { workItems: parseWorkItems(p.workItems, p.scope as string[], criteria) }),
    ...(research === undefined ? {} : { research }),
    ...(proposal === undefined ? {} : { proposal }),
  }
  assertPlanProposal(plan)
  return plan
}
export function validateReview(value: unknown, input: { role: string; version: string; criteria: Criterion[] }): Omit<Review, 'attemptId'> {
  if (!['review', 'gate', 'audit'].includes(input.role)) throw new Error('必须由独立评审角色核验')
  const r = record(value)
  if (r.version !== input.version) throw new Error('评审版本已过期')
  if (!text(r.body)) throw new Error('评审正文缺失')
  if (!['pass', 'reject'].includes(String(r.verdict)) || !Array.isArray(r.items) || r.items.length !== input.criteria.length) {
    throw new Error('评审验收结果不完整')
  }
  const items = r.items.map(v => {
    const i = record(v)
    if (!text(i.id) || typeof i.passed !== 'boolean' || !Array.isArray(i.evidence) || !i.evidence.length || i.evidence.some(e => !text(e))) {
      throw new Error('评审验收证据缺失')
    }
    return { id: i.id, passed: i.passed, evidence: i.evidence as string[] }
  })
  if (new Set(items.map(i => i.id)).size !== items.length || input.criteria.some(c => !items.some(i => i.id === c.id))) throw new Error('评审验收条目不一致')
  if ((r.verdict === 'pass') !== items.every(i => i.passed)) throw new Error('评审结论与条目矛盾')
  const reasons = Array.isArray(r.reasons) ? r.reasons.filter(text) : []
  if (r.verdict === 'reject' && !reasons.length) throw new Error('封驳必须含具体理由')
  if (r.limitations !== undefined && (!Array.isArray(r.limitations) || r.limitations.some(x => !text(x))))
    throw new Error('评审未验项必须为非空正文数组')
  return { role: input.role as Role, version: input.version, verdict: r.verdict as Review['verdict'], body: r.body, items, reasons,
    ...(r.limitations !== undefined ? { limitations: r.limitations as string[] } : {}),
    ...(typeof r.coversOriginal === 'boolean' ? { coversOriginal: r.coversOriginal } : {}),
    ...(['answer', 'change'].includes(String(r.intent)) ? { intent: r.intent as Plan['kind'] } : {}),
  }
}
export function expectedReviewReferences(criterion: Criterion, version: string, proposal = false): string[] {
  return [`artifact:${version}`, ...(proposal ? [] : [
    ...(criterion.checkIds ?? []).map(id => `check:${id}`),
    ...(criterion.observationIds ?? []).map(id => `observation:${id}`),
  ])]
}

/** 一次列出版本与各条引用的全部格式问题，不替模型判断通过或补造证据。 */
export function reviewCorrectionDetails(value: unknown, input: { version: string; criteria: Criterion[]; proposal?: boolean }): string {
  const object = (v: unknown): Record<string, unknown> =>
    v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {}
  const actual = (v: unknown) => v === undefined ? '缺失' : JSON.stringify(v)
  const issues: string[] = []
  const field = (path: string, value: unknown, expected: unknown) =>
    issues.push(`${path}：实际=${actual(value)}；期望=${actual(expected)}`)
  const r = object(value)
  if (r.version !== input.version) field('version', r.version, input.version)
  if (!Array.isArray(r.items)) {
    field('items', r.items, `逐条返回 ${input.criteria.map(c => c.id).join('、')} 的验收结果数组`)
  } else {
    const rows = r.items.map(object)
    for (const criterion of input.criteria) {
      if (!rows.some(row => row.id === criterion.id)) field(`items[id=${criterion.id}]`, undefined, '本项独立判断及引用')
    }
    for (const [index, item] of rows.entries()) {
      const path = `items[${index}]`
      const criterion = input.criteria.find(c => c.id === item.id)
      if (!criterion || rows.filter(row => row.id === item.id).length > 1) {
        field(`${path}.id`, item.id, `唯一验收标识：${input.criteria.map(c => c.id).join('、')}`)
      }
      if (typeof item.passed !== 'boolean') field(`${path}.passed`, item.passed, '保留独立判断，以 boolean 返回')
      if (!criterion) continue
      const expected = expectedReviewReferences(criterion, input.version, input.proposal)
      const evidence = item.evidence
      if (!Array.isArray(evidence) || expected.some(ref => !evidence.includes(ref))
        || evidence.some(ref => !expected.includes(ref))) {
        field(`${path}.evidence（${criterion.id}）`, evidence, expected)
      }
    }
  }
  return [...issues,
    `version 必须逐字等于 ${JSON.stringify(input.version)}，不添加 artifact: 或 contract: 前缀。`,
    'items[].evidence 每个数组元素仅保存一个完整引用标识，不附加空格、破折号或解释，不改用 contract: 前缀。逐项论证按验收 id 写入 body；封驳理由写入 reasons；已有观察正文留在 observations[].output。',
    '上述期望引用仅说明合同格式，不代表证据已存在；保留原独立判断，不猜测或补造检查、观察结果。',
  ].join('\n')
}
export interface DeliveryEvidence {
  checks: { exitCode: number; version?: string; id?: string; command?: string; args?: string[]
    purpose?: 'execution' | 'review'; interrupted?: Check['interrupted'] }[]
  reviews: { verdict: string; role?: string; version?: string; criteriaVersion?: number; attemptId?: string
    items?: Review['items']; intent?: string; coversOriginal?: boolean }[]
  report: string; version?: string; required?: string[]; criteria?: Criterion[]
  attempts?: { id: string; childId?: string }[]; workerId?: string
  original?: string; kind?: Plan['kind']; acceptance?: AcceptanceContract; criteriaVersion?: number
  checkSpecs?: CheckSpec[]; observationSpecs?: ObservationSpec[]; observations?: Observation[]
}
/** 缺失、历史或畸形合同一律停办；调用方必须传宿主持有的原旨与当前合同。 */
export function canDeliver(input: DeliveryEvidence): boolean {
  try { return deliveryEvidenceValid(input) } catch { return false }
}
function deliveryEvidenceValid(input: DeliveryEvidence): boolean {
  if (!text(input.report) || !text(input.version) || !text(input.original)
    || !input.criteria?.length || !input.workerId || !input.attempts?.length
    || !Array.isArray(input.checkSpecs) || !Array.isArray(input.observationSpecs)
    || !input.required?.includes('review') || new Set(input.required).size !== input.required.length
    || input.required.some(role => !['review', 'gate'].includes(role))
    || !input.reviews.length || input.reviews.some(r => r.verdict !== 'pass')) return false
  const contract = validateAcceptanceContract({ acceptance: input.acceptance, criteria: input.criteria,
    checks: input.checkSpecs, observations: input.observationSpecs, original: input.original })
  if (input.criteriaVersion !== contract.criteriaVersion) return false
  const kind = input.kind ?? 'change'
  if (!['answer', 'change'].includes(kind) || kind === 'change' && (!input.checks.length || !input.checkSpecs.length)) return false
  if (new Set(input.attempts.map(a => a.id)).size !== input.attempts.length
    || new Set(input.checks.map(c => c.id)).size !== input.checks.length
    || input.checks.some(c => c.version !== input.version || c.exitCode !== 0 || c.interrupted !== undefined
      || c.purpose !== 'review' || !input.checkSpecs!.some(s => s.id === c.id && s.command === c.command
        && Array.isArray(c.args) && s.args.length === c.args.length && s.args.every((arg, i) => arg === c.args![i])))
    || input.checkSpecs.some(s => !input.checks.some(c => c.id === s.id))) return false
  const observations = input.observations ?? []
  if (observations.some(o => !input.observationSpecs!.some(s => s.id === o.id)
    || o.version !== input.version || o.passed !== true || !text(o.output)
    || !input.reviews.some(r => r.attemptId === o.attemptId))
    || new Set(observations.map(o => JSON.stringify([o.id, o.attemptId]))).size !== observations.length) return false
  const children = new Set<string>()
  for (const role of input.required) {
    const reviews = input.reviews.filter(r => r.role === role && r.version === input.version)
    if (reviews.length !== 1) return false
    const review = reviews[0]!
    if (review.intent !== kind || review.coversOriginal !== true || review.criteriaVersion !== input.criteriaVersion) return false
    const child = input.attempts.find(a => a.id === review.attemptId)?.childId
    if (!child || child === input.workerId || children.has(child)) return false
    children.add(child)
    if (review.items?.length !== input.criteria.length || new Set(review.items.map(i => i.id)).size !== review.items.length) return false
    for (const criterion of input.criteria) {
      const item = review.items.find(i => i.id === criterion.id)
      const expected = [`artifact:${input.version}`, ...criterion.checkIds!.map(id => `check:${id}`),
        ...criterion.observationIds!.map(id => `observation:${id}`)]
      if (!item || item.passed !== true || !Array.isArray(item.evidence)
        || item.evidence.length !== expected.length || new Set(item.evidence).size !== item.evidence.length
        || expected.some(e => !item.evidence.includes(e))
        || criterion.observationIds!.some(id => !observations.some(o => o.id === id && o.attemptId === review.attemptId))) return false
    }
  }
  return input.reviews.every(r => r.version === input.version && input.required!.includes(r.role!))
}
