import type { Plan, Task } from './domain.ts'
import { planFactors } from './domain.ts'

/** 回奏只描述当前派单，整单依赖由调度台账维护；不从正文猜完成状态。 */
export function assertWorkResult(value: unknown, scope: readonly string[]) {
  if (value === undefined) return // 已保存的旧回奏兼容。
  const result = value as { status?: unknown; remaining?: unknown }
  const error = (detail: string): never => { throw Object.assign(new Error(detail), { code: 'work-contract-invalid' }) }
  if (!result || !['progress', 'completed'].includes(String(result.status)) || !Array.isArray(result.remaining)) {
    error('回奏须提供 status=progress|completed 和 remaining 数组')
  }
  const paths = result.remaining as unknown[]
  const outside = paths.filter(p => typeof p !== 'string' || !scope.some(s => p === s || s.endsWith('/') && p.startsWith(s)))
  if (outside.length) error(`remaining 含本项范围外路径：${JSON.stringify(outside)}；本项范围：${JSON.stringify(scope)}。后续子项由系统派工，本项完成须 completed 和空 remaining；若本项尚未完成，只列本项剩余路径。`)
  if (new Set(paths).size !== paths.length || (result.status === 'progress') !== (paths.length > 0)) {
    error('本项 completed 必须为空 remaining；progress 必须列出本项未完成路径且不能重复')
  }
}

/** 采用源分级包的最小编成；环境/体系配置和大任务另过门下，御史负责大任务治理。 */
export function flowPolicy(task: Pick<Task, 'grade' | 'plan'> & Pick<Partial<Task>, 'artifacts'>) {
  const plan = task.plan
  const large = task.grade === 'L' || task.grade === 'XL'
  const paths = [...plan?.scope ?? [], ...task.artifacts?.at(-1)?.files.map(f => f.path) ?? []]
  const environment = plan && planFactors(plan.factors, paths).risk === 'environment'
  const system = paths.some(path => /^(?:AGENTS\.md|\.codebuddy\/|\.cnb\/|src\/role-|cordis\.patch\.)/.test(path))
  const change = plan?.kind === 'change'
  return {
    reviews: change && (large || environment || system) ? ['review', 'gate'] as const : ['review'] as const,
    preApproval: Boolean(change && large),
    audit: Boolean(change && large),
  }
}

/** 新模型计划固定绑定宿主原旨；只计算位置，不猜语义需求、验收或证据映射。 */
export function bindPlanPositions(value: unknown, original: string): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value
  const plan = structuredClone(value) as Plan
  const contract = plan.acceptance
  if (!contract || typeof contract !== 'object' || Array.isArray(contract)) return plan
  contract.original = original
  if (!Array.isArray(contract.requirements)) return plan
  let cursor = 0
  for (const requirement of contract.requirements) {
    if (!requirement || typeof requirement.text !== 'string' || !requirement.text.trim()) continue
    const start = original.indexOf(requirement.text, cursor)
    if (start < 0) {
      delete (requirement as Partial<typeof requirement>).start
      delete (requirement as Partial<typeof requirement>).end
      continue
    }
    requirement.start = start
    requirement.end = start + requirement.text.length
    cursor = requirement.end
  }
  return plan
}

/** 补正诊断只列可确定的原文缺口和显式映射问题，不替调度方生成需求。 */
export function planCorrectionDetails(value: unknown, original: string): string {
  const object = (v: unknown): Record<string, unknown> =>
    v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {}
  const rows = (v: unknown): Record<string, unknown>[] => Array.isArray(v) ? v.map(object) : []
  const plan = object(bindPlanPositions(value, original))
  const requirements = rows(object(plan.acceptance).requirements)
  const criteria = rows(plan.criteria)
  const details: string[] = []
  let cursor = 0
  for (const r of requirements) {
    if (typeof r.start !== 'number' || typeof r.end !== 'number') {
      details.push(`需求 ${String(r.id)} 的 text 不是按顺序出现的原文完整片段：${JSON.stringify(r.text)}`)
      continue
    }
    if (original.slice(cursor, r.start).trim()) details.push(`未覆盖原文 [${cursor},${r.start})：${JSON.stringify(original.slice(cursor, r.start))}`)
    cursor = r.end
  }
  if (original.slice(cursor).trim()) details.push(`未覆盖原文 [${cursor},${original.length})：${JSON.stringify(original.slice(cursor))}`)
  for (const r of requirements) {
    if (!criteria.some(c => Array.isArray(c.requirementIds) && c.requirementIds.includes(r.id))) {
      details.push(`需求 ${String(r.id)} 未被任何验收条目的 requirementIds 引用`)
    }
  }
  for (const c of criteria) {
    for (const [field, targets] of [
      ['requirementIds', requirements], ['checkIds', rows(plan.checks)], ['observationIds', rows(plan.observations)],
    ] as const) {
      const ids = c[field]
      if (!Array.isArray(ids)) details.push(`验收 ${String(c.id)} 缺少 ${field} 数组`)
      else for (const id of ids) {
        if (!targets.some(target => target.id === id)) details.push(`验收 ${String(c.id)} 的 ${field} 引用了不存在的 ${String(id)}`)
      }
    }
    if (Array.isArray(c.requirementIds) && !c.requirementIds.length) details.push(`验收 ${String(c.id)} 未关联任何需求`)
    if (Array.isArray(c.checkIds) && Array.isArray(c.observationIds) && !c.checkIds.length && !c.observationIds.length) {
      details.push(`验收 ${String(c.id)} 未关联检查或观察`)
    }
  }
  return details.join('\n')
}
