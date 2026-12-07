import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { readFileSync } from 'node:fs'

type Row = { id: string; status: string; createdAt?: string; at?: string; stop?: unknown }
const scope = { window: {} as { NPCTaskOrder: { compare(a: Row, b: Row): number } } }
vm.runInNewContext(readFileSync(new URL('../docs/ui-prototype/order.js', import.meta.url), 'utf8'), scope)
const sorted = (rows: Row[]) => rows.slice().sort(scope.window.NPCTaskOrder.compare).map(t => t.id)

test('看板待裁优先，同类按创建时间倒序，与 UUID 顺序无关', () => {
  assert.deepEqual(sorted([
    { id: 'z-old', status: 'delivered', createdAt: '2026-11-20T00:00:00Z' },
    { id: 'a-new', status: 'delivered', createdAt: '2026-11-23T00:00:00Z' },
    { id: 'ruling', status: 'queued', stop: {}, createdAt: '2026-11-19T00:00:00Z' },
    { id: 'running', status: 'running' },
  ]), ['ruling', 'running', 'a-new', 'z-old'])
})

test('缺失和无效日期排在同类有效日期后，等时编号稳定排序', () => {
  assert.deepEqual(sorted([
    { id: 'd-clock', status: 'delivered', at: '16:24' },
    { id: 'b', status: 'delivered', createdAt: '2026-11-23T00:00:00Z' },
    { id: 'a', status: 'delivered', at: '2026-11-23T00:00:00Z' },
    { id: 'c-invalid', status: 'delivered', createdAt: 'invalid' },
  ]), ['a', 'b', 'c-invalid', 'd-clock'])
})
