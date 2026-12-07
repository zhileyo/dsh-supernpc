import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'
import { transform } from 'esbuild'
import { projectTask } from '../src/view.ts'
import type { Task } from '../src/domain.ts'

const helperUrl = new URL('../docs/ui-prototype/collection.js', import.meta.url)
const scope = vm.createContext({ window: {} })
if (existsSync(helperUrl)) vm.runInContext(await readFile(helperUrl, 'utf8'), scope)
const collection = scope.window.NPCCollection
const plain = (value: any) => JSON.parse(JSON.stringify(value))

test('任务各真实字段支持 Unicode、大小写和首尾空白检索，项目独立精确筛选', () => {
  for (const field of ['id', 'title', 'role', 'requirement', 'projectName', 'projectId', 'cwd', 'range']) {
    assert.equal(collection.taskMatches({ [field]: ' Ｃafé/AbC ' }, ' cafe\u0301/abc '), true, field)
  }
  const task = { id: 't1', title: '甲项目', projectId: 'Ｐ１', requirement: '修复数据' }
  assert.equal(collection.taskMatches(task, '修复', ' p1 '), true)
  assert.equal(collection.taskMatches(task, '', 'p'), false)
  assert.equal(collection.taskMatches(task, '不存在'), false)
  assert.equal(collection.taskMatches({ title: '甲', role: '乙' }, '甲乙'), false)
  assert.equal(collection.taskMatches({}, 'undefined'), false)
  assert.equal(collection.taskMatches({}, 'object'), false)
  assert.equal(collection.taskMatches(null, ''), false)
  assert.equal(collection.taskMatches({ title: null, role: {} }, ''), true)
})

test('100 任务按现有 order 排序后筛选分批，无遗漏、重复或源数组变更', async () => {
  vm.runInContext(await readFile(new URL('../docs/ui-prototype/order.js', import.meta.url), 'utf8'), scope)
  const tasks = Object.freeze(Array.from({ length: 100 }, (_, i) => Object.freeze({
    id: `t${String(i).padStart(3, '0')}`, title: `任务${i}`, projectId: i % 2 ? 'p1' : 'p2',
    requirement: i % 5 ? '日常办理' : '目标修复', status: 'running', createdAt: '2026-11-23T00:00:00Z',
  })).reverse())
  const before = tasks.map(t => t.id)
  const sorted = tasks.slice().sort(scope.window.NPCTaskOrder.compare)
  const selected = sorted.filter(t => collection.taskMatches(t, '目标', 'p2'))
  assert.deepEqual(selected.map(t => t.id), Array.from({ length: 10 }, (_, i) => `t${String(i * 10).padStart(3, '0')}`))
  const found: any[] = []
  let offset = 0
  do {
    const batch = collection.page(selected, { limit: 3, offset })
    assert.equal(batch.total, 10)
    found.push(...batch.items)
    offset = batch.nextOffset
    if (!batch.hasMore) break
  } while (offset < selected.length)
  assert.deepEqual(found, selected)
  assert.equal(offset, 10)
  assert.deepEqual(tasks.map(t => t.id), before)
})

test('审计按真实投影字段查询，kind 不从详情猜测异常，也不合并异常分类', () => {
  const items = Object.freeze([
    Object.freeze({ id: 'E1', task: 'T1', actor: '系统', action: '办差受阻', detail: 'Ｃafé', timestamp: '2026-11-22T23:59:59Z', revision: 12 }),
    Object.freeze({ id: 'E2', task: 'T2', actor: '门下', action: '实际验证', detail: '失败但并非停办', timestamp: '2026-11-23T12:00:00Z' }),
    Object.freeze({ id: 'E3', task: 'T1', actor: '系统', kind: 'write-error', action: '写入待核', detail: '结果待核', timestamp: '2026-11-23T23:59:59.999Z' }),
  ])
  for (const query of ['e1', 't1', '系统', '办差受阻', 'cafe\u0301', '2026-11-22', '12']) {
    assert.ok(collection.auditFilter(items, { query }).some((e: any) => e.id === 'E1'), query)
  }
  assert.deepEqual(plain(collection.auditFilter(items, { kind: '办差受阻' })), [items[0]])
  assert.deepEqual(plain(collection.auditFilter(items, { kind: 'WRITE-ERROR', taskId: 't1', actor: '系统' })), [items[2]])
  assert.equal(collection.auditFilter(items, { kind: 'error' }).length, 0)
  assert.equal(collection.auditFilter(items, { kind: '停办' }).length, 0)
  assert.equal(collection.auditFilter(items, { kind: '写入待核' }).length, 0)
  assert.equal(collection.auditFilter(items, { taskId: 'T' }).length, 0)
  assert.equal(collection.auditFilter(items, { actor: '门' }).length, 0)
  assert.equal(collection.auditFilter([null, {}, { detail: {} }], { query: 'undefined' }).length, 0)
  assert.deepEqual(plain(collection.auditFilter(undefined)), [])
})

test('审计真实 projectTask 输出可检索，不要求新增 kind 字段', () => {
  const task = {
    id: 'real-task', text: '验证检索', source: 'command', status: 'queued', round: 1,
    attempts: [], artifacts: [], reviews: [], checks: [], createdAt: '2026-11-23T00:00:00Z',
  } as unknown as Task
  const projected = projectTask(task, [{
    id: 'event-42', taskId: task.id, revision: 2, at: '2026-11-23T01:00:00Z', kind: 'attempt-error', detail: '模型不可用',
  }])
  assert.equal(collection.taskMatches(projected, '验证检索'), true)
  assert.equal(collection.auditFilter(projected.audit, { kind: '办差受阻', taskId: 'real-task', query: '模型不可用' }).length, 1)
  assert.equal(collection.auditFilter(projected.audit, { kind: 'attempt-error' }).length, 0)
})

test('时间范围包含 UTC 日期末尾和带时区时间，缺值/非法时间不误入有效范围', () => {
  const items = [
    { id: 0, timestamp: '2026-11-22T23:59:59.999Z' },
    { id: 1, timestamp: '2026-11-23T00:00:00Z' },
    { id: 2, timestamp: '2026-11-24T07:59:59.999+08:00' },
    { id: 3, timestamp: '2026-11-24T00:00:00Z' },
    { id: 4, at: '2026-11-23T12:00:00Z' },
    { id: 5, timestamp: '坏日期' }, { id: 6, at: '12:00' }, { id: 7 },
  ]
  assert.deepEqual(plain(collection.auditFilter(items, { from: '2026-11-23', to: '2026-11-23' })).map((e: any) => e.id), [1, 2, 4])
  assert.deepEqual(plain(collection.auditFilter(items, { from: '2026-11-23T00:00:00Z', to: '2026-11-23T00:00:00Z' })).map((e: any) => e.id), [1])
  for (const options of [{ from: '坏日期' }, { to: '2026-02-30' }, { from: '2026-11-24', to: '2026-11-23' }]) {
    assert.equal(collection.auditFilter(items, options).length, 0)
  }
})

test('1000 审计交集筛选后分页，保持同时间组顺序与对象身份', () => {
  const items = Object.freeze(Array.from({ length: 1000 }, (_, i) => Object.freeze({
    id: i, task: i % 2 ? 't2' : 't1', actor: i % 3 ? '系统' : '门下',
    action: i % 5 ? '实际验证' : '办差受阻', detail: `记录${i}`, timestamp: '2026-11-23T12:00:00Z',
  })))
  const selected = collection.auditFilter(items, { taskId: 't1', actor: '系统', kind: '办差受阻', from: '2026-11-23', to: '2026-11-23', query: '记录' })
  const expected = items.filter(e => e.id % 10 === 0 && e.id % 3 !== 0)
  assert.equal(selected.length, 66)
  const result: any[] = []
  for (let offset = 0; offset < selected.length;) {
    const batch = collection.page(selected, { limit: 17, offset })
    assert.equal(batch.total, 66)
    result.push(...batch.items)
    assert.equal(batch.hasMore, batch.nextOffset < 66)
    offset = batch.nextOffset
  }
  assert.deepEqual(result, expected)
  assert.ok(result.every((e, i) => e === expected[i]))
  assert.equal(items.length, 1000)
})

test('分页默认 50，参数规范化、末页及空集合契约明确', () => {
  const items = Object.freeze(Array.from({ length: 100 }, (_, i) => i))
  assert.deepEqual(plain(collection.page(items)), { items: items.slice(0, 50), total: 100, hasMore: true, nextOffset: 50 })
  assert.deepEqual(plain(collection.page(items, { limit: 3.9, offset: 98.9 })), { items: [98, 99], total: 100, hasMore: false, nextOffset: 100 })
  assert.deepEqual(plain(collection.page(items, { offset: 1000 })), { items: [], total: 100, hasMore: false, nextOffset: 100 })
  for (const limit of [0, -1, NaN, Infinity, '20', null]) {
    assert.equal(collection.page(items, { limit, offset: -1 }).items.length, 50)
  }
  for (const offset of [NaN, Infinity, '20', null]) {
    assert.equal(collection.page(items, { offset }).items[0], 0)
  }
  assert.deepEqual(plain(collection.page(undefined, null)), { items: [], total: 0, hasMore: false, nextOffset: 0 })
  const batch = collection.page(items)
  batch.items.pop()
  assert.equal(items.length, 100)
})

// 执行真实 client.ts；宿主替身只提供生命周期、工作区目录和官方命令回执。
async function clientContext() {
  const catalog: any = { phase: 'ready', ids: ['s1', 's2'], byId: { s1: {}, s2: { cwd: '/b' } } }
  const workspaces: any = { phase: 'ready', items: [
    { workspaceId: 'p1', title: '甲项目', path: '/a', sessionIds: ['s1'] },
    { workspaceId: 'p2', title: '乙项目', path: '/b', sessionIds: ['s2'] },
  ] }
  const calls: any[] = []
  let listener: any, panel: any, summon: any, effect: any, reply: any, plugin: any
  const child = { postMessage: (value: any) => { reply = value } }
  const React = {
    createElement: (type: any, props: any, ...children: any[]) => {
      if (type === 'iframe') props.ref.current = { contentWindow: child }
      return { type, props, children }
    },
    useRef: () => ({ current: null }), useMemo: (fn: any) => fn(), useEffect: (fn: any) => { effect = fn },
  }
  const ctx = {
    sessions: { list: { getSnapshot: () => catalog }, create: async () => {
      catalog.ids.push('s3')
      catalog.byId.s3 = { cwd: '/b' }
      return 's3'
    } },
    workspaces: { list: { getSnapshot: () => workspaces } },
    remote: { commands: { execute: async (sid: string, line: string) => {
      calls.push({ sid, line })
      return { ok: true, value: { result: { kind: 'success', text: line === '/npc-board context'
        ? JSON.stringify({ tasks: [], settings: {}, court: { sourceSession: sid } })
        : line.startsWith('/npc-board create ') ? '已受理 33333333-3333-3333-3333-333333333333' : '{}' } } }
    } } },
    slots: { inject: (_: any, fn: any) => fn(), register: (options: any, fn: any) => {
      if (options.name === 'main') panel = fn().type
      if (options.name === 'conversation.input.left') summon = (sid: string) => fn({ sessionId: sid }).props.onClick()
    } },
    layout: { selectPanel: () => {} },
  }
  const sandbox = vm.createContext({
    crypto, __NPC_DOCUMENT__: '__NPC_CHANNEL__',
    window: { __ModuleLoader__: { load: (value: any) => { plugin = value.factory(() => React) } },
      addEventListener: (name: string, fn: any) => { if (name === 'message') listener = fn }, removeEventListener: () => {} },
  })
  vm.runInContext((await transform(await readFile(new URL('../src/client.ts', import.meta.url), 'utf8'), { loader: 'ts' })).code, sandbox)
  plugin.apply(ctx)
  const tree = panel({ ctx })
  effect()
  const channel = tree.children[0].props.srcDoc
  const request = async (action = 'context', payload: any = {}) => {
    await listener({ source: child, data: { channel, id: crypto.randomUUID(), action, payload } })
    assert.equal(reply.error, undefined)
    return plain(reply.value)
  }
  return { catalog, workspaces, calls, summon, request }
}

test('courtContext 使用现有根会话与真实 workspace 归属，未找到留空而非猜目录', async () => {
  const h = await clientContext()
  assert.deepEqual((await h.request()).courtContext, { sessionId: 's1', projectName: '甲项目', cwd: '/a' })
  h.summon('s2')
  assert.deepEqual((await h.request()).courtContext, { sessionId: 's2', projectName: '乙项目', cwd: '/b' })
  h.workspaces.items[1].sessionIds = []
  assert.equal((await h.request()).courtContext.projectName, '乙项目')
  h.workspaces.items = []
  assert.deepEqual((await h.request()).courtContext, { sessionId: 's2', projectName: '', cwd: '' })
  h.catalog.ids = ['s1']
  assert.equal((await h.request()).courtContext.sessionId, 's1')
  h.catalog.ids = []
  assert.deepEqual((await h.request()).courtContext, { sessionId: '', projectName: '', cwd: '' })
})

test('courtContext 工作区归属优先于目录，不误用空目录匹配或子会话', async () => {
  const h = await clientContext()
  h.catalog.byId.s1.cwd = '/b'
  assert.equal((await h.request()).courtContext.projectName, '甲项目')
  h.catalog.byId.s1.cwd = ''
  h.workspaces.items = [{ workspaceId: 'empty', title: '空项目', path: '', sessionIds: [] }]
  assert.deepEqual((await h.request()).courtContext, { sessionId: 's1', projectName: '', cwd: '' })
  h.catalog.byId.s1.parentId = 'parent'
  h.summon('s1')
  assert.equal((await h.request()).courtContext.sessionId, 's2')
})

test('新增只读上下文不改变已有跨项目下旨及朝议成功路由', async () => {
  const h = await clientContext()
  await h.request('create', { text: '跨项目下旨', role: '中书令', projectId: 'p2' })
  const snapshot = await h.request()
  assert.deepEqual(snapshot.courtContext, { sessionId: 's3', projectName: '乙项目', cwd: '/b' })
  assert.equal(snapshot.court.sourceSession, 's3')
  await h.request('court', { action: 'view' })
  assert.equal(h.calls.at(-1).sid, 's3')
  assert.match(h.calls.at(-1).line, /^\/npc-court view /)
})
