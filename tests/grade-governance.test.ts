import { test } from 'node:test'
import assert from 'node:assert/strict'
import { changeGrade } from '../src/grade-governance.ts'
import type { Task } from '../src/domain.ts'

function task(): Task {
  return { id: 't', revision: 7, sessionId: 's', source: 'command:s:t', text: '修改文件', createdAt: '',
    status: 'stopped', archived: false, grade: 'S0', calls: 6, steps: 9, round: 1, rejections: 2,
    attempts: [], reviews: [], negative: [], artifacts: [], checks: [], proposals: [],
    plan: { kind: 'change', factors: { files: 1, domains: 1, risk: 'none', parallel: false }, scope: ['a.txt'], criteria: [{ id: 'C1', text: '正确' }], checks: [] } }
}
const decision = { grade: 'M' as const, reason: '需独立门下复核', expectedRevision: 7, sessionId: 's' }
test('旧人工改级入口对所有状态均拒绝，原旨、方案、预算和历史不变', () => {
  for (const status of ['queued', 'running', 'stopped', 'delivered', 'cancelled'] as const) {
    const before = { ...task(), status }
    const snapshot = structuredClone(before)
    assert.throws(() => changeGrade(before, decision), /下旨|人工改级/)
    assert.deepEqual(before, snapshot)
  }
})
