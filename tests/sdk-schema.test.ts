import { test } from 'node:test'
import assert from 'node:assert/strict'
import { assertObjectJsonSchema } from '@deepseek-ai/dsh-tools'
import { criterionSchema, observationSchema, acceptanceSchema, validateAcceptanceContract } from '../src/acceptance.ts'

test('原旨、条陈与观察 schema 通过已安装 SDK 的真实子集校验', () => {
  for (const schema of [criterionSchema, observationSchema, acceptanceSchema]) {
    assert.doesNotThrow(() => assertObjectJsonSchema(schema))
  }
})

test('SDK schema 子集不降低领域原旨完整性门槛', () => {
  assert.equal(acceptanceSchema.required.some(field => String(field) === 'original'), false)
  const acceptance = { original: '完整原旨', criteriaVersion: 1,
    requirements: [{ id: 'r', text: '完整原旨', start: 0, end: 4 }] }
  const criteria = [{ id: 'ac', text: '齐备', requirementIds: ['r'], checkIds: [], observationIds: ['o'] }]
  const contract = { acceptance, criteria, observations: [{ id: 'o', text: '核对' }], checks: [] }
  assert.doesNotThrow(() => validateAcceptanceContract(contract))
  for (const invalid of [
    { ...contract, acceptance: { ...acceptance, criteriaVersion: 0 } },
    { ...contract, acceptance: { ...acceptance, original: undefined } },
    { ...contract, acceptance: { ...acceptance, requirements: [] } },
    { ...contract, criteria: [{ ...criteria[0]!, requirementIds: ['r', 'r'] }] },
    { ...contract, criteria: [{ ...criteria[0]!, id: '非法 标识' }] },
    { ...contract, observations: [{ id: 'o', text: '' }] },
  ]) assert.throws(() => validateAcceptanceContract(invalid))
})
