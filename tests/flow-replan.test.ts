import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { Store } from '../src/store.ts'
import { Pipeline } from '../src/pipeline.ts'
import { reviewOrder } from '../src/documents.ts'
import type { Plan } from '../src/domain.ts'

const original = '修改环境文件'
const check = { id: 'c', command: process.execPath, args: ['-e', 'process.exit(0)'] }
const plan: Plan = {
  kind: 'change', factors: { files: 1, domains: 1, risk: 'environment', parallel: false },
  scope: ['a.txt'], checks: [check], observations: [],
  criteria: [{ id: 'a', text: '环境文件正确', requirementIds: ['r'], checkIds: ['c'], observationIds: [] }],
  acceptance: { original, criteriaVersion: 1, requirements: [{ id: 'r', text: original, start: 0, end: original.length }] },
  proposal: { changes: '修改环境文件', verification: '检查环境文件', done: '环境文件正确' },
}

test('环境 M 无需前置重拟，正常施工后独立门下复审交旨', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'onenpc-flow-replan-'))
  const cwd = join(directory, 'source')
  execFileSync('git', ['init', '--quiet', cwd])
  const store = new Store(join(directory, 'ledger'))
  const calls: string[] = []
  let rejected = false
  const pipeline = new Pipeline(store, { async run(input) {
    calls.push(input.role)
    if (input.role === 'plan') return {
      childId: input.attemptId, output: '重拟环境方案',
      structured: { ...plan, proposal: { ...plan.proposal!, changes: '重新核对环境边界后修改' } },
    }
    if (input.role === 'work') {
      writeFileSync(join(input.cwd!, 'a.txt'), '正确')
      return { childId: input.attemptId, output: '【施工方案】\n做什么：修改环境文件\n如何验证：核对正文\nDONE：正文正确\n【回奏】\n- 状态：✅ 完成' }
    }
    const reject = input.role === 'gate' && input.version?.startsWith('plan-') && !rejected
    if (reject) rejected = true
    return { childId: input.attemptId, output: reject ? '重拟方案' : '独立核对通过', structured: {
      version: input.version, verdict: reject ? 'reject' : 'pass', body: reject ? '须核对环境边界' : '环境边界已核对',
      reasons: reject ? ['须核对环境边界'] : [], intent: 'change', coversOriginal: !reject, criteriaVersion: 1,
      items: [{ id: 'a', passed: !reject, evidence: [`artifact:${input.version}`,
        ...(input.version?.startsWith('plan-') ? [] : ['check:c'])] }],
    } }
  } }, { allowedChecks: [check] })
  try {
    const task = store.intake({ source: 'replan', sessionId: 's', text: original, cwd, plan })
    await pipeline.run(task.id)
    const result = store.get(task.id)
    assert.equal(result.status, 'delivered', result.stopReason)
    assert.equal(result.grade, 'M')
    assert.equal(result.plan?.workItems, undefined)
    assert.deepEqual(calls, ['work', 'review', 'gate'])
    assert.equal(result.planChanges, undefined)
    assert.equal(result.preApproval, undefined)
    assert.equal(rejected, false)
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }) }
})

test('修改评审的最终引用白名单包含当前合同的独立观察', () => {
  const directory = mkdtempSync(join(tmpdir(), 'onenpc-flow-observation-'))
  const store = new Store(directory)
  try {
    const task = store.intake({ source: 'observation', sessionId: 's', text: original, plan: {
      ...plan, observations: [{ id: 'o', text: '核对环境正文' }],
      criteria: [{ ...plan.criteria[0]!, observationIds: ['o'] }],
    } })
    const prompt = reviewOrder({ task, role: 'review', artifact: {
      id: 'v', attemptId: 'w', hash: 'hash', files: [], diff: '',
    }, checks: [], reviews: [] })
    assert.match(prompt.split('\n').find(line => line.startsWith('只允许引用'))!, /observation:o/)
    assert.doesNotMatch(prompt, /observation:other/)
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }) }
})
