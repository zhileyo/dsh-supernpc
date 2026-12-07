import assert from 'node:assert/strict'
import { parsePlan } from '../src/domain.ts'
import type { Plan } from '../src/domain.ts'
import type { RunInput } from '../src/pipeline.ts'

/** 仅用于测试：把已声明的验证绑定到 fixture 的完整原旨，不用于生产补映射。 */
export function fixtureContract(input: string | Pick<RunInput, 'prompt'>, plan: Plan): Plan {
  let original: string
  if (typeof input === 'string') original = input
  else {
    const start = input.prompt.indexOf('- 目标：')
    const end = input.prompt.indexOf('\n- 工作目录：', start)
    assert.ok(start >= 0 && end > start, '立项 fixture 必须从诏令读取原始旨意')
    original = input.prompt.slice(start + '- 目标：'.length, end)
  }
  const observations = plan.observations ?? []
  return parsePlan({
    ...plan,
    acceptance: { original, criteriaVersion: 1,
      requirements: [{ id: 'req1', text: original, start: 0, end: original.length }] },
    observations,
    criteria: plan.criteria.map(c => ({ ...c, requirementIds: ['req1'],
      checkIds: plan.checks.map(check => check.id), observationIds: observations.map(o => o.id) })),
  }, { original })
}

export const fixtureProposal = {
  changes: '按已声明范围修改 fixture 正文',
  verification: '运行合同中已声明且获授权的验证命令，并由独立角色复核',
  done: '原旨全部验收条目通过，实际正文和独立验证证据完整',
}
