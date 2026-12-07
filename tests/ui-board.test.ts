import assert from 'node:assert/strict'
import { test } from 'node:test'
import { build } from 'esbuild'
import { runInNewContext } from 'node:vm'

test('客户端分页桥保留会话归属，不读取全量台账', async () => {
  const listeners: Record<string, (event: any) => Promise<void>> = {}
  const commands: Array<{ sid: string; line: string }> = []
  let failChanges = false
  let changed = false
  const target = { postMessage: (_value: any) => {} }
  let panel: any
  let plugin: any
  const React = {
    createElement: (type: any, props: any) => {
      if (typeof type === 'function') panel = () => type(props)
      return {}
    },
    useRef: () => ({ current: { contentWindow: target } }),
    useMemo: (fn: () => any) => fn(),
    useEffect: (fn: () => any) => fn(),
  }
  const catalog: any = { ids: ['s1', 's2', 'npc-child'], byId: {
    s1: { cwd: '/tmp/a' }, s2: { cwd: '/tmp/b' }, 'npc-child': { parentId: 's1' },
  } }
  const ctx = {
    sessions: { list: { getSnapshot: () => catalog } },
    workspaces: { list: { getSnapshot: () => ({ items: [] }) } },
    slots: { inject: (_name: string, fn: () => any) => fn(),
      register: (slot: any, fn: () => any) => { if (slot.name === 'main') fn() } },
    remote: { commands: { execute: async (sid: string, line: string) => {
      commands.push({ sid, line })
      if (failChanges && sid === 's1' && line.includes('changes')) throw new Error('游标无效，请重新读取首页')
      let data: any = {}
      if (line.includes('summaries')) data = { items: [{
        id: sid === 's1' ? '11111111-1111-1111-1111-111111111111' : '22222222-2222-2222-2222-222222222222',
        sessionId: sid, revision: 1,
      }], hasMore: !line.includes('-page'), nextCursor: line.includes('-page') ? null : `${sid}-page`, eventCursor: `${sid}-event` }
      if (line.includes('changes')) data = { items: changed ? [{ taskId: 'changed', revision: 2 }] : [], hasMore: false, cursor: `${sid}-next-event` }
      if (line.includes('detail')) data = { id: line.split(' ').at(-1), sessionId: sid, revision: 1 }
      if (line.includes(' export ')) data = { format: 'onenpc.v3', task: { id: line.split(' ').at(-1), sessionId: sid },
        events: Array.from({ length: 120 }, (_, id) => ({ id: `${sid}:${id}`, detail: 'full-history' })) }
      return { ok: true, value: { result: { kind: 'success', text: JSON.stringify(data) } } }
    } } },
  }
  const source = await build({ entryPoints: ['src/client.ts'], write: false, platform: 'browser', format: 'iife' })
  runInNewContext(source.outputFiles[0].text, {
    __NPC_DOCUMENT__: '__NPC_CHANNEL__', crypto: { randomUUID: () => 'test-channel' },
    window: { __ModuleLoader__: { load: (module: any) => { plugin = module.factory(() => React) } },
      addEventListener: (name: string, fn: any) => { listeners[name] = fn }, removeEventListener() {} },
  })
  plugin.apply(ctx)
  panel()
  const request = async (action: string, payload: any = {}) => {
    let reply: any
    target.postMessage = value => { reply = value }
    await listeners.message({ source: target, data: { channel: 'test-channel', id: Math.random().toString(), action, payload } })
    assert.equal(reply?.error, undefined, reply?.error)
    return reply.value
  }
  const first = await request('summaries')
  assert.equal(first.tasks.length, 2)
  assert.equal(commands.some(c => c.line.includes('snapshot')), false)
  await request('more-tasks')
  assert.ok(commands.some(c => c.sid === 's1' && c.line.includes('s1-page')))
  await request('changes')
  assert.ok(commands.some(c => c.sid === 's2' && c.line.includes('s2-event')))
  changed = true
  const beforeChange = commands.filter(c => c.line.includes('summaries')).length
  await request('changes')
  assert.equal(commands.filter(c => c.line.includes('summaries')).length, beforeChange + 4, '变化后只重新读取已加载的两页摘要')
  changed = false
  failChanges = true
  const failed = await request('changes')
  assert.equal(failed.tasks.length, 2, '游标失败仍保留既有摘要')
  assert.match(failed.storageWarning, /游标无效/)
  failChanges = false
  const retry = await request('summaries')
  assert.equal(retry.storageWarning, '')
  await request('detail', { id: '22222222-2222-2222-2222-222222222222' })
  assert.deepEqual(commands.at(-1), { sid: 's2', line: '/npc-board detail 22222222-2222-2222-2222-222222222222' })
  const archive = await request('export-task', { id: '22222222-2222-2222-2222-222222222222' })
  assert.equal(archive.events.length, 120, '导出不受已读取的审计页限制')
  assert.equal(archive.task.sessionId, 's2')
  const allAudit = await request('export-audit')
  assert.equal(allAudit.length, 240, '所有摘要页的全量审计显式读取，重复摘要不重复导出')
  catalog.ids = ['s1']
  let denied: any
  target.postMessage = value => { denied = value }
  await listeners.message({ source: target, data: { channel: 'test-channel', id: 'removed', action: 'detail',
    payload: { id: '22222222-2222-2222-2222-222222222222' } } })
  assert.ok(denied.error)
  assert.equal(commands.some(c => c.sid === 'npc-child'), false)
})
