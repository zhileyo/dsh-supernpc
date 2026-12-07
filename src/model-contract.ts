import type { ObjectJsonSchema } from '@deepseek-ai/dsh-tools'
import type { Grade, Plan, Task } from './domain.ts'
import { parsePlan, expectedReviewReferences, initialGrade, assertPlanProposal } from './domain.ts'

/** 只适配新派单的模型草案；显式合同和历史执行不进入此边界。 */
export const modelContract = 'draft-v1' as const
type Row = Record<string, unknown>
const string = { type: 'string' }
const integer = { type: 'integer' }
const boolean = { type: 'boolean' }
const array = (items: unknown) => ({ type: 'array', items })
const object = (properties: Row, required = Object.keys(properties)) =>
  ({ type: 'object', properties, required, additionalProperties: false })
const choice = (...values: string[]) => ({ type: 'string', enum: values })
const command = object({ command: string, args: array(string) })
const judgment = object({ passed: boolean, reason: string })
const observation = object({ passed: boolean, output: string })

export const draftSchemas: Record<string, ObjectJsonSchema> = {
  plan: object({
    kind: choice('answer', 'change'),
    factors: object({ files: integer, domains: integer, risk: choice('none', 'environment', 'production', 'irreversible'), parallel: boolean }),
    scope: array(string),
    criteria: array(object({
      text: string, requirements: array(integer),
      checks: array(command), observations: array(string),
    })),
    proposal: object({ changes: string, verification: string, done: string }),
    research: object({ question: string, urls: array(string) }),
    budget: integer,
    workItems: array(object({
      role: choice('工部尚书', '户部尚书', '兵部尚书', '礼部尚书'),
      scope: array(string), criteria: array(integer), dependsOn: array(integer), goal: string,
    })),
  }, ['kind', 'factors', 'scope', 'criteria']),
  review: object({
    intent: choice('answer', 'change'), coversOriginal: boolean,
    items: array(judgment), observations: array(observation), limitations: array(string),
  }, ['intent', 'coversOriginal', 'items', 'observations', 'limitations']),
  work: object({
    status: choice('progress', 'completed'),
    remaining: array(integer),
    findings: array(object({ kind: choice('risk', 'follow-up'), text: string, state: choice('open', 'resolved') })),
  }, ['status']),
  research: object({ claims: array(object({ source: integer, quote: string, version: string })) }),
  knowledge: object({ verdict: choice('pass', 'reject'), reason: string, evidence: array(integer) }),
} as Record<string, ObjectJsonSchema>
draftSchemas.gate = draftSchemas.review!
draftSchemas.audit = draftSchemas.review!
const revisionSchema = object({
  factors: (draftSchemas.plan!.properties as Row).factors, scope: array(string), checks: array(command),
  proposal: (draftSchemas.plan!.properties as Row).proposal, budget: integer,
  workItems: (draftSchemas.plan!.properties as Row).workItems,
  criteriaCorrections: array(object({ criterion: integer, text: string, reason: string })),
  observationCorrections: array(object({ observation: integer, text: string, reason: string })),
  resolutions: array(object({ negative: integer, resolution: string, previous: string, next: string }, ['negative', 'resolution'])),
}, ['factors', 'scope', 'checks', 'proposal', 'workItems']) as ObjectJsonSchema

export function draftSchemaFor(role: string, correction = false, revision = false) {
  const schema = role === 'plan' && revision ? revisionSchema : draftSchemas[role]
  if (!schema || !correction) return schema
  const partial = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(partial)
    if (!value || typeof value !== 'object') return value
    return Object.fromEntries(Object.entries(value).map(([key, item]) =>
      [key, key === 'required' ? [] : partial(item)]))
  }
  return partial(schema) as ObjectJsonSchema
}

export class ModelContractError extends Error {
  readonly issues: { path: string; detail: string }[]
  constructor(issues: { path: string; detail: string }[]) {
    super(issues.map(i => `${i.path || '结果'}：${i.detail}`).join('\n'))
    this.issues = issues
  }
}
const row = (v: unknown): Row => v && typeof v === 'object' && !Array.isArray(v) ? v as Row : {}
const nonempty = (v: unknown): v is string => typeof v === 'string' && Boolean(v.trim())

/** 原文分行编号只提供选择锚点；对应关系仍由中书判断，独立评审核对语义覆盖。 */
export function modelRequirements(original: string) {
  const result: { id: string; text: string; start: number; end: number }[] = []
  let start = 0
  for (const text of original.split('\n')) {
    if (text.trim()) result.push({ id: `r${result.length + 1}`, text, start, end: start + text.length })
    start += text.length + 1
  }
  return result
}
export function requirementMenu(original: string) {
  return modelRequirements(original).map((r, index) => ({ number: index + 1, text: r.text }))
}

/** 收集所有结构问题，补正只开放这些路径，已合法的相邻字段保持原值。 */
function shapeIssues(value: unknown, schema: Row, path = '', issues: ModelContractError['issues'] = []) {
  const invalid = (detail: string) => issues.push({ path, detail })
  if (schema.type === 'object') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) invalid('须为对象')
    else {
      const properties = schema.properties as Row
      for (const key of schema.required as string[] ?? []) {
        if (!(key in row(value))) issues.push({ path: path ? `${path}.${key}` : key, detail: '字段缺失' })
      }
      for (const [key, item] of Object.entries(row(value))) {
        if (properties[key]) shapeIssues(item, properties[key] as Row, path ? `${path}.${key}` : key, issues)
        else issues.push({ path: path ? `${path}.${key}` : key, detail: '模型无需填写此字段' })
      }
    }
  } else if (schema.type === 'array') {
    if (!Array.isArray(value)) invalid('须为数组')
    else value.forEach((item, index) => shapeIssues(item, schema.items as Row, `${path}.${index}`, issues))
  } else if (schema.type === 'integer') {
    if (!Number.isSafeInteger(value)) invalid('须为整数')
  } else if (typeof value !== schema.type) invalid(`须为 ${String(schema.type)}`)
  else if (schema.enum && !(schema.enum as unknown[]).includes(value)) invalid(`须为 ${JSON.stringify(schema.enum)}`)
  return issues
}

export function mergeDraft(previous: unknown, patch: unknown, issues: ModelContractError['issues']): unknown {
  const paths = issues.map(i => i.path)
  const merge = (before: unknown, after: unknown, path: string): unknown => {
    if (paths.some(p => p === path || path.startsWith(p + '.') || p === '')) return after === undefined ? before : structuredClone(after)
    if (!paths.some(p => p.startsWith(path ? path + '.' : ''))) return structuredClone(before)
    if (Array.isArray(before)) {
      const length = Math.max(before.length, Array.isArray(after) ? after.length : 0)
      return Array.from({ length }, (_, index) => merge(before[index], Array.isArray(after) ? after[index] : undefined,
        path ? `${path}.${index}` : String(index))).filter(v => v !== undefined)
    }
    const result = { ...row(before) }
    for (const key of new Set([...Object.keys(row(before)), ...Object.keys(row(after))])) {
      const next = merge(row(before)[key], row(after)[key], path ? `${path}.${key}` : key)
      if (next === undefined) delete result[key]
      else result[key] = next
    }
    return result
  }
  return merge(previous, patch, '')
}

function selections(value: unknown, count: number, path: string, issues: ModelContractError['issues'], allowEmpty = false): number[] {
  if (!Array.isArray(value) || value.some(n => !Number.isSafeInteger(n) || n < 1 || n > count)
    || new Set(value).size !== value.length || !allowEmpty && !value.length) {
    issues.push({ path, detail: `请选择${allowEmpty ? '零个或多个' : '至少一个'}不重复的编号，范围 1～${count}` })
    return []
  }
  return value as number[]
}

export function bindModelPlan(value: unknown, original: string, requestedGrade?: Grade): Plan {
  const issues = shapeIssues(value, draftSchemas.plan! as unknown as Row)
  if (issues.length) throw new ModelContractError(issues)
  const draft = row(value)
  const requirements = modelRequirements(original)
  const checks: Plan['checks'] = []
  const observations: NonNullable<Plan['observations']> = []
  const covered = new Set<number>()
  const criteria = (draft.criteria as Row[]).map((c, index) => {
    const selected = selections(c.requirements, requirements.length, `criteria.${index}.requirements`, issues)
    selected.forEach(n => covered.add(n))
    if (!nonempty(c.text)) issues.push({ path: `criteria.${index}.text`, detail: '验收标准不能为空' })
    const checkIds = (c.checks as Row[]).map((spec, j) => {
      if (!nonempty(spec.command)) issues.push({ path: `criteria.${index}.checks.${j}.command`, detail: '验证入口不能为空' })
      // 同一命令可对应多条标准；只保留一份实际执行合同。
      let check = checks.find(s => s.command === spec.command && JSON.stringify(s.args) === JSON.stringify(spec.args))
      if (!check) {
        check = { id: `c${checks.length + 1}`, command: spec.command as string, args: spec.args as string[] }
        checks.push(check)
      }
      return check.id
    })
    const observationIds = (c.observations as string[]).map((text, j) => {
      if (!nonempty(text)) issues.push({ path: `criteria.${index}.observations.${j}`, detail: '观察标准不能为空' })
      const spec = { id: `o${observations.length + 1}`, text }
      observations.push(spec)
      return spec.id
    })
    if (!checkIds.length && !observationIds.length) issues.push({ path: `criteria.${index}`, detail: '须提供对应检查或独立观察' })
    return { id: `a${index + 1}`, text: c.text as string, requirementIds: selected.map(n => requirements[n - 1]!.id),
      checkIds: [...new Set(checkIds)], observationIds }
  })
  if (!criteria.length) issues.push({ path: 'criteria', detail: '须有验收条目' })
  else if (requirements.some((_, i) => !covered.has(i + 1))) {
    const detail = `验收遗漏需求编号：${requirements.map((_, i) => i + 1).filter(n => !covered.has(n)).join('、')}；修正对应关系或补充验收条目`
    criteria.forEach((_, i) => issues.push({ path: `criteria.${i}.requirements`, detail }))
    issues.push({ path: `criteria.${criteria.length}`, detail })
  }
  const workItems = (draft.workItems as Row[] | undefined)?.map((w, index, all) => ({
    id: `w${index + 1}`, role: w.role, scope: w.scope,
    criteria: selections(w.criteria, criteria.length, `workItems.${index}.criteria`, issues).map(n => `a${n}`),
    dependsOn: selections(w.dependsOn, all.length, `workItems.${index}.dependsOn`, issues, true).map(n => `w${n}`), goal: w.goal,
  }))
  if (issues.length) throw new ModelContractError(issues)
  const plan = { ...draft, criteria, checks, observations,
    acceptance: { original, criteriaVersion: 1, requirements },
    ...(workItems ? { workItems } : {}),
  }
  try {
    const parsed = parsePlan(plan, { original })
    assertPlanProposal(parsed, initialGrade(parsed, requestedGrade))
    if (parsed.kind === 'change' && ['L', 'XL'].includes(initialGrade(parsed, requestedGrade)) && !parsed.workItems?.length) {
      throw new Error('L/XL 须有覆盖全部验收的子任务编成')
    }
    return parsed
  }
  catch (error) {
    const message = String(error)
    const path = /子任务|依赖/.test(message) ? 'workItems' : /方案/.test(message) ? 'proposal'
      : /范围|路径/.test(message) ? 'scope' : /判级/.test(message) ? 'factors'
      : /budget|预算|捆绑/.test(message) ? 'budget' : /kind|任务类型/.test(message) ? 'kind' : 'criteria'
    throw new ModelContractError([{ path, detail: message }])
  }
}

/** 封驳重拟固定原旨与映射；有独立依据时仅调度方可纠正其生成的标准正文。 */
export function bindModelRevision(value: unknown, fixed: Plan, original: string, requestedGrade?: Grade,
  context?: import('./domain.ts').Attempt['revisionContext']): Plan {
  const issues = shapeIssues(value, revisionSchema as unknown as Row)
  if (issues.length) throw new ModelContractError(issues)
  const draft = row(value)
  const criteria = structuredClone(fixed.criteria)
  const observations = structuredClone(fixed.observations ?? [])
  const correct = (field: 'criteriaCorrections' | 'observationCorrections') => {
    const entries = draft[field] as Row[] | undefined ?? []
    const seen = new Set<number>()
    entries.forEach((entry, i) => {
      const number = entry[field === 'criteriaCorrections' ? 'criterion' : 'observation'] as number
      const target = field === 'criteriaCorrections' ? criteria[number - 1] : observations[number - 1]
      const ids = field === 'criteriaCorrections' ? [target?.id] :
        criteria.filter(c => c.observationIds?.includes(target?.id ?? '')).map(c => c.id)
      if (context?.criteriaOwner !== 'plan' || !target || seen.has(number)
        || !context.negative.some(n => n.criteria.some(id => ids.includes(id)))
        || !nonempty(entry.text) || !nonempty(entry.reason) || entry.text === target.text) {
        issues.push({ path: `${field}.${i}`, detail: '只能纠正中书生成且有当前独立封驳依据的标准；编号不重复，须有新正文和纠错理由，用户标准不可改' })
      } else target.text = entry.text
      seen.add(number)
    })
  }
  correct('criteriaCorrections')
  correct('observationCorrections')
  const specs = draft.checks as Row[]
  if (specs.length !== fixed.checks.length) issues.push({ path: 'checks', detail: `按固定检查顺序返回 ${fixed.checks.length} 个命令，不能删除验收检查` })
  const checks = specs.map((spec, i) => ({ id: fixed.checks[i]?.id ?? '', command: spec.command, args: spec.args }))
  const workItems = (draft.workItems as Row[]).map((w, i, all) => ({
    ...w, id: `w${i + 1}`,
    criteria: selections(w.criteria, fixed.criteria.length, `workItems.${i}.criteria`, issues).map(n => fixed.criteria[n - 1]!.id),
    dependsOn: selections(w.dependsOn, all.length, `workItems.${i}.dependsOn`, issues, true).map(n => `w${n}`),
  }))
  if (issues.length) throw new ModelContractError(issues)
  try {
    const { criteriaCorrections: _criteria, observationCorrections: _observations, resolutions: _resolutions, ...semantic } = draft
    const corrected = JSON.stringify(criteria) !== JSON.stringify(fixed.criteria)
      || JSON.stringify(observations) !== JSON.stringify(fixed.observations ?? [])
    const plan = parsePlan({ ...fixed, ...semantic, kind: fixed.kind,
      acceptance: { ...fixed.acceptance, criteriaVersion: fixed.acceptance!.criteriaVersion + (corrected ? 1 : 0) },
      criteria, observations, checks, workItems }, { original })
    assertPlanProposal(plan, initialGrade(plan, requestedGrade))
    return plan
  } catch (error) {
    const message = String(error)
    const path = /子任务|依赖/.test(message) ? 'workItems' : /方案/.test(message) ? 'proposal'
      : /范围|路径/.test(message) ? 'scope' : /判级/.test(message) ? 'factors' : /预算|budget/.test(message) ? 'budget' : 'checks'
    throw new ModelContractError([{ path, detail: message }])
  }
}

export function bindModelReview(value: unknown, task: Task, version: string, proposal: boolean) {
  const issues = shapeIssues(value, draftSchemas.review! as unknown as Row)
  if (issues.length) throw new ModelContractError(issues)
  const draft = row(value)
  const criteria = task.plan!.criteria
  const items = draft.items as Row[]
  const specs = proposal ? [] : task.plan!.observations ?? []
  const observed = draft.observations as Row[]
  if (items.length !== criteria.length) issues.push({ path: 'items', detail: `按验收顺序返回 ${criteria.length} 项判断` })
  if (observed.length !== specs.length) issues.push({ path: 'observations', detail: `按观察顺序返回 ${specs.length} 项实际结果` })
  items.forEach((item, i) => { if (!nonempty(item.reason)) issues.push({ path: `items.${i}.reason`, detail: '须保存实际核对依据或具体缺陷' }) })
  observed.forEach((o, i) => { if (!nonempty(o.output)) issues.push({ path: `observations.${i}.output`, detail: '须保存实际观察正文' }) })
  const limitations = draft.limitations as unknown[]
  limitations.forEach((v, i) => {
    if (!nonempty(v)) issues.push({ path: `limitations.${i}`, detail: '未验项须为非空正文' })
  })
  if (issues.length) throw new ModelContractError(issues)
  const observations = observed.map((o, i) => ({ id: specs[i]!.id, passed: o.passed as boolean, output: o.output as string }))
  // 引用只在宿主核对本版实际证据后绑定；失败的证据不能支持 passed。
  const boundItems = items.map((item, i) => {
    const criterion = criteria[i]!
    if (!proposal && item.passed) {
      for (const id of criterion.checkIds ?? []) {
        const spec = task.plan!.checks.find(s => s.id === id)!
        const artifact = task.artifacts.find(a => a.id === version)
        const check = task.checks.findLast(c => c.id === id && c.version === version && c.purpose === 'review'
          && artifact && c.isolation?.inputHash === artifact.hash
          && c.command === spec.command && JSON.stringify(c.args) === JSON.stringify(spec.args))
        if (!check || check.exitCode !== 0 || check.interrupted) {
          issues.push({ path: `items.${i}`, detail: `检查 ${id} 缺少本版成功的独立执行证据，不能判通过` })
        }
      }
      for (const id of criterion.observationIds ?? []) {
        if (!observations.some(o => o.id === id && o.passed)) issues.push({ path: `items.${i}`, detail: `观察 ${id} 未通过，不能判通过` })
      }
    }
    return { id: criterion.id, passed: item.passed, evidence: expectedReviewReferences(criterion, version, proposal) }
  })
  if (issues.length) throw new ModelContractError(issues)
  return { version, intent: draft.intent, coversOriginal: draft.coversOriginal,
    verdict: items.every(i => i.passed) ? 'pass' : 'reject',
    body: items.map((item, i) => `${criteria[i]!.id}：${String(item.reason)}`).join('\n'),
    reasons: items.filter(i => !i.passed).map(i => i.reason), items: boundItems,
    observations, limitations: draft.limitations }
}

export function bindModelWork(value: unknown, scope: readonly string[], attemptId: string) {
  const issues = shapeIssues(value, draftSchemas.work! as unknown as Row)
  const draft = row(value)
  const remaining = draft.status === 'completed' ? [] :
    selections(draft.remaining, scope.length, 'remaining', issues).map(n => scope[n - 1]!)
  const findings = Array.isArray(draft.findings) ? draft.findings as unknown[] : []
  findings.forEach((f, i) => {
    if (!nonempty(row(f).text)) issues.push({ path: `findings.${i}.text`, detail: '遗留正文不能为空' })
  })
  if (issues.length) throw Object.assign(new ModelContractError(issues), { code: 'work-contract-invalid' })
  return { ...draft, remaining,
    findings: (draft.findings as Row[] | undefined ?? []).map((f, i) => ({ ...f, id: `f-${attemptId}-${i + 1}` })) }
}

export function bindModelResearch(value: unknown, sources: readonly { id: string }[]) {
  const issues = shapeIssues(value, draftSchemas.research! as unknown as Row)
  if (issues.length) throw new ModelContractError(issues)
  const claims = (row(value).claims as Row[]).map((claim, i) => {
    const selected = selections([claim.source], sources.length, `claims.${i}.source`, issues)
    return { sourceId: selected.length ? sources[selected[0]! - 1]!.id : '', quote: claim.quote, version: claim.version }
  })
  if (issues.length) throw new ModelContractError(issues)
  return { claims }
}

export function bindModelKnowledge(value: unknown, subject: { candidateId: string; bodyHash: string }, evidence: readonly string[]) {
  const issues = shapeIssues(value, draftSchemas.knowledge! as unknown as Row)
  const draft = row(value)
  const selected = selections(draft.evidence, evidence.length, 'evidence', issues)
  if (!nonempty(draft.reason)) issues.push({ path: 'reason', detail: '须提供专审依据或具体缺陷' })
  if (issues.length) throw new ModelContractError(issues)
  return { candidateId: subject.candidateId, bodyHash: subject.bodyHash,
    verdict: draft.verdict, reason: draft.reason, evidence: selected.map(n => evidence[n - 1]!) }
}
