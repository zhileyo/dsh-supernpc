import type { CheckSpec, Criterion } from './domain.ts'

export interface Requirement { id: string; text: string; start: number; end: number }
export interface AcceptanceContract {
  original: string
  criteriaVersion: number
  requirements: Requirement[]
}
export interface ObservationSpec { id: string; text: string }
export interface Observation {
  id: string; version: string; attemptId: string; passed: boolean; output: string
}

const nonempty = (v: unknown): v is string => typeof v === 'string' && Boolean(v.trim())
const identifier = (v: unknown): v is string => typeof v === 'string' && /^[a-zA-Z0-9_-]+$/.test(v)
function object(v: unknown): Record<string, unknown> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('原旨验收合同缺失或结构无效')
  return v as Record<string, unknown>
}
function ids(v: unknown, label: string): string[] {
  if (!Array.isArray(v) || v.some(id => !identifier(id)) || new Set(v).size !== v.length) {
    throw new Error(`验收映射 ${label} 必须为无重复的标识数组`)
  }
  return [...v] as string[]
}
function unique(items: { id: string }[], label: string) {
  if (items.some(i => !identifier(i.id)) || new Set(items.map(i => i.id)).size !== items.length) {
    throw new Error(`${label}标识无效或重复`)
  }
}

/** 只验证显式合同，不用散文猜需求，不为旧计划虚构任何映射。 */
export function validateAcceptanceContract(input: {
  acceptance: unknown; criteria: Criterion[]; checks: CheckSpec[]; observations?: ObservationSpec[]; original?: string
}): AcceptanceContract {
  const a = object(input.acceptance)
  if (!nonempty(a.original) || input.original !== undefined && a.original !== input.original
    || !Number.isSafeInteger(a.criteriaVersion) || (a.criteriaVersion as number) < 1
    || !Array.isArray(a.requirements) || !a.requirements.length) throw new Error('原旨验收合同必须绑定原文、清单版本和需求')
  const original = a.original
  const requirements = a.requirements.map(v => {
    const r = object(v)
    if (!identifier(r.id) || !nonempty(r.text) || !Number.isSafeInteger(r.start) || !Number.isSafeInteger(r.end)
      || (r.start as number) < 0 || (r.end as number) <= (r.start as number) || (r.end as number) > original.length
      || original.slice(r.start as number, r.end as number) !== r.text) throw new Error('需求范围或正文与原旨不一致')
    return { id: r.id, text: r.text, start: r.start as number, end: r.end as number }
  })
  unique(requirements, '需求')
  let end = 0
  for (const r of [...requirements].sort((a, b) => a.start - b.start)) {
    if (r.start < end || original.slice(end, r.start).trim()) throw new Error('需求重叠或未覆盖全部原旨')
    end = r.end
  }
  if (original.slice(end).trim()) throw new Error('需求未覆盖全部原旨')
  const observations = input.observations ?? []
  unique(input.criteria, '验收')
  unique(input.checks, '验证')
  unique(observations, '观察')
  if (!input.criteria.length || input.criteria.some(c => !nonempty(c.text))
    || input.checks.some(c => !nonempty(c.command) || !Array.isArray(c.args) || c.args.some(v => typeof v !== 'string'))
    || observations.some(o => !nonempty(o.text))) throw new Error('验收、验证或观察合同无效')
  const covered = new Set<string>()
  for (const c of input.criteria) {
    const requirementIds = ids(c.requirementIds, 'requirementIds')
    const checkIds = ids(c.checkIds, 'checkIds')
    const observationIds = ids(c.observationIds, 'observationIds')
    if (!requirementIds.length || !checkIds.length && !observationIds.length
      || requirementIds.some(id => !requirements.some(r => r.id === id))
      || checkIds.some(id => !input.checks.some(s => s.id === id))
      || observationIds.some(id => !observations.some(s => s.id === id))) throw new Error('验收映射缺失或引用不存在的需求、验证、观察')
    requirementIds.forEach(id => covered.add(id))
  }
  if (requirements.some(r => !covered.has(r.id))) throw new Error('验收未覆盖全部原旨需求')
  return { original, criteriaVersion: a.criteriaVersion as number, requirements }
}

/** SDK 仅接受其结构化子集；标识、容量、唯一性及原旨覆盖由上方领域规则强制校验。 */
const idSchema = { type: 'string', description: '非空字母数字下划线或连字符标识' } as const
const idListSchema = { type: 'array', items: idSchema, description: '无重复的标识数组' } as const
export const criterionSchema = {
  type: 'object',
  properties: { id: idSchema, text: { type: 'string' },
    requirementIds: { ...idListSchema, description: '至少一条原旨需求标识，无重复' }, checkIds: idListSchema, observationIds: idListSchema },
  required: ['id', 'text', 'requirementIds', 'checkIds', 'observationIds'], additionalProperties: false,
} as const
export const observationSchema = {
  type: 'object', properties: { id: idSchema, text: { type: 'string' } },
  required: ['id', 'text'], additionalProperties: false,
} as const
export const acceptanceSchema = {
  type: 'object',
  properties: {
    original: { type: 'string', description: '可省略，宿主固定绑定完整原旨' }, criteriaVersion: { type: 'integer', description: '正整数验收版本，首次为1' },
    requirements: { type: 'array', description: '非空需求数组，原文区间须覆盖全部原旨', items: {
      type: 'object', properties: { id: idSchema, text: { type: 'string' },
        start: { type: 'integer', description: 'UTF16原文起点，非负' }, end: { type: 'integer', description: 'UTF16原文终点，大于起点' } },
      required: ['id', 'text'], additionalProperties: false,
    } },
  },
  required: ['criteriaVersion', 'requirements'], additionalProperties: false,
} as const
