import test from 'node:test'
import assert from 'node:assert/strict'
import { projectTask } from '../src/view.ts'
import type { Task } from '../src/domain.ts'
import type { Event } from '../src/store.ts'

function task(): Task {
  return {
    id: 't1', revision: 1, text: '核对正文', source: 'command', sessionId: 's1', createdAt: '2026-11-23T00:00:00Z',
    status: 'stopped', archived: false, round: 1, calls: 1, steps: 1, rejections: 0, negative: [],
    plan: { kind: 'answer', factors: { files: 0, modules: 0, lines: 0, risk: 'none', crossRepo: false },
      scope: [], checks: [], criteria: [{ id: 'A1', text: '原标准' }], budget: 0 },
    proposals: [], artifacts: [], checks: [], reviews: [],
    attempts: [{
      id: 'a1', round: 1, role: 'research', startAt: '2026-11-23T00:01:00Z', input: '查证', state: 'accepted',
      context: { scope: [], criteria: [{ id: 'A1', text: '当前标准' }], dependencies: [], rejections: [] },
      snapshot: { acceptance: [{ id: 'A1', text: '派单标准', status: 'fail', evidence: ['check:c1'], reviews: [] }] } as any,
    }],
    stopReason: '文案含预算但实际是授权停办',
    stop: { category: 'authorization', reason: '需补授权', at: '', lastActivity: '', artifacts: [],
      remaining: { calls: 1, steps: 1 }, conditions: ['补授权'], actions: ['resume'] },
  } as Task
}

test('派单验收以保存快照为准，不从当前标准或评审回填；旧档案保留兼容', () => {
  const t = task()
  const projected = projectTask(t, [])
  const run = projected.rounds[0].nodes.find((n: any) => n.kind === '查证').attempts[0]
  assert.deepEqual(run.input.acceptance, [{
    id: 'A1', text: '派单标准', status: 'fail', state: 'fail', evidence: ['check:c1'], reviews: [],
  }])
  assert.equal(run.role, '翰林学士')
  delete t.attempts[0]!.snapshot
  assert.equal(projectTask(t, []).rounds[0].nodes.find((n: any) => n.kind === '查证').input.acceptance[0].state, 'todo')
})

test('停办分类优先真实 category；通知、研究、稽核和补偿起居记录中文映射', () => {
  const t = task()
  const kinds = ['research-verified', 'audit-verified', 'delivery-notified', 'delivery-notification-pending',
    'compensation-unknown', 'knowledge-replayed']
  const events = kinds.map((kind, i) => ({ id: String(i), kind, at: t.createdAt, taskId: t.id, revision: 1, detail: '' })) as Event[]
  const result = projectTask(t, events)
  assert.equal(result.stop.kind, 'authorization')
  assert.equal(result.stop.category, 'authorization')
  assert.deepEqual(result.audit.map((e: any) => e.action),
    ['翰林查证留档', '御史稽核留档', '交旨通知送达', '交旨通知待重试', '补偿结果待核', '经验回放'])
  assert.deepEqual(result.notification, t.notification)
})
