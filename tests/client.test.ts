import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { transform } from 'esbuild'
import vm from 'node:vm'

// 运行真实客户端脚本，仅替代宿主 React 生命周期和远程接口。
async function client(storage = new Map<string, string>()) {
  const calls: { sid: string; line: string }[] = []
  const created: any[] = []
  const replies: any[] = []
  const copies: string[] = []
  const failedReads = new Set<string>()
  const effects: (() => void)[] = []
  const listeners = new Map<string, (event: any) => any>()
  const insets = { leading: 160, top: 48, left: 0, frameLeft: 0, frameTop: 0 }
  const observers: { callback: () => void; disconnected: boolean }[] = []
  class Observer {
    disconnected = false
    constructor(publicCallback: () => void) { this.callback = publicCallback; observers.push(this) }
    callback: () => void
    observe() {}
    disconnect() { this.disconnected = true }
  }
  const htmlElement = { parentElement: null }
  const hostFrame = {
    parentElement: htmlElement,
    getBoundingClientRect: () => ({ left: insets.left, top: 0 }),
    querySelector: () => ({ getBoundingClientRect: () => ({ bottom: insets.top }) }),
  }
  const catalog: any = { phase: 'ready', ids: ['s1', 's2', 'child', 'npc-root'], byId: {
    s1: { displayTitle: '甲会话', cwd: '/a' },
    s2: { displayTitle: '乙会话', cwd: '/b' },
    child: { parentId: 's1' },
    'npc-root': { displayTitle: '内部执行根' },
  } }
  const workspaces = { phase: 'ready', items: [
    { workspaceId: 'p1', title: '甲项目', path: '/a', sessionIds: ['s1'] },
    { workspaceId: 'p2', title: '乙项目', path: '/b', sessionIds: ['s2'] },
  ] }
  const taskIds: Record<string, string> = {
    s1: '11111111-1111-1111-1111-111111111111',
    s2: '22222222-2222-2222-2222-222222222222',
    s3: '33333333-3333-3333-3333-333333333333',
  }
  let Panel: any
  let summon: any
  let plugin: any
  const childWindow = { postMessage: (message: any) => replies.push(message) }
  const React = {
    createElement(type: any, props: any, ...children: any[]) {
      if (type === 'iframe') props.ref.current = {
        contentWindow: childWindow, parentElement: hostFrame,
        getBoundingClientRect: () => ({ left: insets.frameLeft, top: insets.frameTop }),
      }
      return { type, props, children }
    },
    useState: (value: any) => [value, () => {}],
    useMemo: (fn: () => any) => fn(),
    useRef: (value: any) => ({ current: value }),
    useEffect: (fn: () => void) => effects.push(fn),
    useSyncExternalStore: (_: any, read: () => any) => read(),
  }
  const ctx = {
    sessions: {
      list: { getSnapshot: () => catalog, subscribe: () => () => {} },
      async create(input: any) {
        created.push(input)
        catalog.ids.push('s3')
        catalog.byId.s3 = { displayTitle: '新会话', cwd: '/b' }
        return 's3'
      },
    },
    workspaces: { list: { getSnapshot: () => workspaces, subscribe: () => () => {} } },
    remote: { commands: { async execute(sid: string, line: string) {
      calls.push({ sid, line })
      if (line.startsWith('/npc-board summaries') && failedReads.has(sid)) return { ok: false, error: { message: '会话不可读取' } }
      const text = line.startsWith('/npc-board summaries')
        ? JSON.stringify({ items: [{ id: taskIds[sid], sessionId: sid }], nextCursor: null, eventCursor: `${sid}-event` })
        : line === '/npc-board context'
          ? JSON.stringify({ settings: { maxCalls: 16 }, court: { roster: [{ id: 'zhongshu' }], session: null, sourceSession: sid }, morning: { status: 'never', items: [] } })
        : line.startsWith('/npc-board create ') ? `已受理 ${taskIds[sid]}` : '{}'
      return { ok: true, value: { result: { kind: 'success', text } } }
    } } },
    slots: {
      inject: (_: string, fn: () => void) => fn(),
      register: (options: any, fn: any) => {
        if (options.name === 'main') Panel = fn().type
        if (options.name === 'conversation.input.left') summon = fn({ sessionId: 's1' }).props.onClick
      },
    },
    layout: { selectPanel: () => {} },
  }
  const scope = vm.createContext({
    crypto, __NPC_DOCUMENT__: '__NPC_CHANNEL__',
    navigator: { clipboard: { writeText: async (text: string) => { copies.push(text) } } },
    localStorage: { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value) },
    ResizeObserver: Observer, MutationObserver: Observer,
    window: {
      getComputedStyle: (element: any) => ({
        getPropertyValue: (name: string) => element === htmlElement ? ''
          : `${name === '--dsh-frame-leading-clearance' ? insets.leading : insets.top}px`,
      }),
      __ModuleLoader__: { load: (value: any) => { plugin = value.factory(() => React) } },
      addEventListener: (name: string, listener: any) => listeners.set(name, listener),
      removeEventListener: (name: string) => listeners.delete(name),
    },
  })
  vm.runInContext((await transform(await readFile(new URL('../src/client.ts', import.meta.url), 'utf8'), { loader: 'ts' })).code, scope)
  plugin.apply(ctx)
  const tree = Panel({ ctx })
  const cleanups = effects.map(fn => fn()) as unknown as (() => void)[]
  const frame = tree.children.find((node: any) => node?.type === 'iframe')
  async function request(action: string, payload: any = {}) {
    const id = crypto.randomUUID()
    await listeners.get('message')!({ source: childWindow, data: { id, channel: frame.props.srcDoc, action, payload } })
    return replies.find(reply => reply.id === id)
  }
  return { tree, calls, created, copies, request, catalog, summon, workspaces, failedReads, storage,
    insets, observers, replies, listeners, frame, close: () => cleanups.forEach(fn => fn()) }
}

test('真实客户端桥完整转发长文角色配置、旨意、经验、治理和复制正文', async () => {
  const h = await client()
  try {
    await h.request('summaries')
    const text = '长文条陈\n'.repeat(21000)
    const fields = { name: '承旨官', duty: '统筹', description: text, instructions: text, prompt: text, model: null }
    assert.equal((await h.request('save-role-config', { roleId: '中书令', sessionId: 's1', fields, expectedRevision: 0 })).error, undefined)
    const save = h.calls.find(c => c.line.startsWith('/npc-board save-role-config '))!
    assert.deepEqual(JSON.parse(save.line.replace('/npc-board save-role-config ', '')).fields, fields)
    assert.equal((await h.request('create', { role: '中书令', text, projectId: 'p1' })).error, undefined)
    assert.equal(JSON.parse(h.calls.find(c => c.line.startsWith('/npc-board create '))!.line.replace('/npc-board create ', '')).text, text)
    const taskId = '11111111-1111-1111-1111-111111111111'
    assert.equal((await h.request('knowledge', { taskId, action: 'propose', options: { solution: text } })).error, undefined)
    assert.ok(h.calls.some(c => c.line.startsWith('/npc-knowledge propose ') && c.line.includes(JSON.stringify(text))))
    assert.equal((await h.request('task-action', { id: taskId, action: 'revise', options: { reason: text } })).error, undefined)
    assert.ok(h.calls.some(c => c.line.startsWith('/npc-board revise ') && c.line.includes(JSON.stringify(text))))
    assert.equal((await h.request('copy-text', { text })).error, undefined)
    assert.deepEqual(h.copies, [text])
  } finally { h.close() }
})

test('更名后沿用旧外观，新键优先且保存只写新键', async () => {
  const oldKey = 'dsh-onenpc-ui-appearance-v1'
  const newKey = 'dsh-supernpc-ui-appearance-v1'
  const old = { design: 'celadon', layout: 'canvas', theme: 'dark' }
  const next = { design: 'inkstone', layout: 'recommended', theme: 'light' }
  const h = await client(new Map([[oldKey, JSON.stringify(old)]]))
  try {
    assert.equal(JSON.stringify((await h.request('appearance')).value), JSON.stringify(old))
    assert.equal((await h.request('save-appearance', next)).error, undefined)
    assert.deepEqual(JSON.parse(h.storage.get(newKey)!), next)
    assert.equal(h.storage.get(oldKey), JSON.stringify(old))
    assert.equal(JSON.stringify((await h.request('appearance')).value), JSON.stringify(next))
    assert.match((await h.request('save-appearance', { ...next, theme: 'invalid' })).error, /外观/)
    assert.deepEqual(JSON.parse(h.storage.get(newKey)!), next)
  } finally { h.close() }
})

test('礼部委托和经验命令继承旨意归属，禁止未知动作和不可访问来源', async () => {
  const h = await client()
  try {
    await h.request('summaries')
    const taskId = '11111111-1111-1111-1111-111111111111'
    assert.equal((await h.request('create', { role: '礼部尚书', text: '核对指引', projectId: 'p1' })).error, undefined)
    assert.equal((await h.request('knowledge', { taskId, action: 'list' })).error, undefined)
    assert.ok(h.calls.some(c => c.sid === 's1' && c.line.startsWith(`/npc-knowledge list ${taskId}`)))
    const before = h.calls.length
    assert.ok((await h.request('knowledge', { taskId, action: 'delete' })).error)
    assert.ok((await h.request('knowledge', { taskId: '99999999-9999-9999-9999-999999999999', action: 'list' })).error)
    assert.equal(h.calls.length, before)
  } finally { h.close() }
})

test('标题栏安全区跟随宿主变化，扣除面板偏移并在卸载时清理', async () => {
  const h = await client()
  const latest = () => h.replies.filter(reply => reply.type === 'frame-insets').at(-1).value
  assert.equal(latest().leading, 160)
  assert.equal(latest().top, 48)
  h.insets.leading = 84
  h.observers[1].callback()
  assert.equal(latest().leading, 84)
  h.insets.frameLeft = 240
  h.insets.frameTop = 48
  h.observers[0].callback()
  assert.equal(latest().leading, 0)
  assert.equal(latest().top, 0)
  h.insets.frameLeft = 0
  h.insets.frameTop = 0
  h.insets.leading = 160
  await h.request('frame-insets')
  assert.equal(latest().leading, 160)
  const count = h.replies.length
  await h.listeners.get('message')!({ source: {}, data: { channel: h.frame.props.srcDoc, action: 'frame-insets', id: 'foreign' } })
  assert.equal(h.replies.length, count)
  h.close()
  assert.ok(h.observers.every(observer => observer.disconnected))
  assert.equal(h.listeners.size, 0)
  h.observers[0].callback()
  assert.equal(h.replies.length, count)
})

test('看板默认汇总全部根会话，不显示来源选择条', async () => {
  const h = await client()
  const result = await h.request('summaries')
  assert.equal(result.error, undefined)
  assert.equal(result.value.tasks.length, 2)
  assert.deepEqual(h.calls.map(call => call.sid), ['s1', 's2'])
  assert.equal(result.value.projects.length, 2)
  const context = await h.request('context')
  assert.equal(context.value.court.roster.length, 1)
  assert.equal(context.value.court.session, null)
  assert.equal(context.value.morning.status, 'never')
  assert.equal(h.tree.children.some((node: any) => node?.type === 'div'), false)
})

test('朝议后台和取消通过宿主官方命令，携带精确场次且拒绝未知操作', async () => {
  const h = await client()
  try {
    for (const action of ['auto', 'cancel']) {
      const result = await h.request('court', { action, payload: { sessionId: 'COURT-9' } })
      assert.equal(result.error, undefined)
      assert.equal(h.calls.at(-1)?.line, `/npc-court ${action} {"sessionId":"COURT-9"}`)
      assert.equal(h.calls.at(-1)?.sid, 's1')
    }
    assert.ok((await h.request('court', { action: 'unknown' })).error)
  } finally { h.close() }
})
test('切换来源后旧场次取消仍绑定原来源，不重写当前选择，越权来源拒绝', async () => {
  const h = await client()
  try {
    await h.request('role-config', { roleId: '中书令', sessionId: 's2' })
    assert.equal(h.replies.filter(r => r.type === 'court-source').at(-1).value.sessionId, 's2')
    const result = await h.request('court', { action: 'cancel', sourceSessionId: 's1', payload: { sessionId: 'COURT-1' } })
    assert.equal(result.error, undefined)
    assert.equal(h.calls.at(-1)?.sid, 's1')
    assert.equal((await h.request('context')).value.court.sourceSession, 's2')
    assert.ok((await h.request('court', { action: 'cancel', sourceSessionId: 'child', payload: { sessionId: 'COURT-1' } })).error)
  } finally { h.close() }
})
test('百官配置读选定来源，保存固定打开时会话，不写子会话或已移除会话', async () => {
  const h = await client()
  try {
    await h.request('role-config', { roleId: '中书令', sessionId: 's1' })
    assert.equal(h.calls.at(-1)?.sid, 's1')
    await h.request('role-config', { roleId: '中书令', sessionId: 's2' })
    const payload = { roleId: '中书令', sessionId: 's1', expectedRevision: 0, fields: null }
    await h.request('save-role-config', payload)
    assert.deepEqual(h.calls.at(-1), { sid: 's1', line: '/npc-board save-role-config {"roleId":"中书令","fields":null,"expectedRevision":0}' })
    const before = h.calls.length
    assert.match((await h.request('save-role-config', { ...payload, sessionId: 'child' })).error, /来源会话/)
    h.catalog.ids = h.catalog.ids.filter((id: string) => id !== 's1')
    assert.match((await h.request('save-role-config', payload)).error, /来源会话/)
    assert.equal(h.calls.length, before)
  } finally { h.close() }
})

test('跨项目下旨后朝议快照与操作使用同一新来源会话', async () => {
  const h = await client()
  await h.request('create', { text: '新项目旨意', role: '中书令', projectId: 'p2' })
  const snapshot = await h.request('context')
  assert.equal(snapshot.value.court.sourceSession, 's3')
  await h.request('court', { action: 'view' })
  assert.ok(h.calls.some(call => call.sid === 's3' && call.line.startsWith('/npc-court view')))
  const invalid = await h.request('court', { action: '随意调用' })
  assert.match(invalid.error, /操作无效/)
})

test('选择项目后按宿主工作区创建会话再下旨，操作回到原归属会话', async () => {
  const h = await client()
  await h.request('summaries')
  const result = await h.request('create', { projectId: 'p2', role: '中书令', text: '乙项目任务', requestedGrade: 'M' })
  assert.equal(result.error, undefined)
  assert.equal(h.created.length, 1)
  assert.equal(h.created[0].workspaceId, 'p2')
  assert.equal(h.calls.at(-1)?.sid, 's3')
  assert.match(h.calls.at(-1)!.line, /"requestedGrade":"M"/)
  await h.request('summaries')
  await h.request('task-action', { id: result.value, action: 'stop' })
  assert.equal(h.calls.at(-1)?.sid, 's3')
  const before = h.calls.length
  const denied = await h.request('create', { projectId: 'unknown', role: '中书令', text: '不应下旨' })
  assert.ok(denied.error)
  assert.equal(h.calls.length, before)
  const unknown = await h.request('task-action', { id: '44444444-4444-4444-4444-444444444444', action: 'stop' })
  assert.ok(unknown.error)
  assert.equal(h.calls.length, before)
})

test('非法下旨品级在创建项目会话或发送命令前拒绝', async () => {
  const h = await client()
  await h.request('summaries')
  const before = h.calls.length
  const denied = await h.request('create', { projectId: 'p2', role: '中书令', text: '非法品级', requestedGrade: 'bad' })
  assert.match(denied.error, /品级/)
  assert.equal(h.created.length, 0)
  assert.equal(h.calls.length, before)
})

test('召 NPC 默认当前项目并沿用会话，项目或归属消失不误派操作', async () => {
  const h = await client()
  h.summon()
  const snapshot = await h.request('summaries')
  assert.equal(snapshot.value.defaultProjectId, 'p1')
  await h.request('create', { projectId: 'p1', role: '中书令', text: '当前项目任务' })
  assert.equal(h.created.length, 0)
  assert.equal(h.calls.at(-1)?.sid, 's1')
  h.catalog.ids = ['s2']
  const before = h.calls.length
  const removed = await h.request('task-action', { id: snapshot.value.tasks[0].id, action: 'stop' })
  assert.ok(removed.error)
  assert.equal(h.calls.length, before)
  h.workspaces.items = []
  const unavailable = await h.request('create', { projectId: 'p1', role: '中书令', text: '已删除项目' })
  assert.ok(unavailable.error)
  assert.equal(h.created.length, 0)
  assert.equal(h.calls.length, before)
})

test('部分台账读取失败明确提示，不保留旧会话的操作路由', async () => {
  const h = await client()
  const initial = await h.request('summaries')
  h.failedReads.add('s1')
  const partial = await h.request('summaries')
  assert.equal(partial.value.tasks.length, 2, '读取失败保留旧摘要，并撤回失败来源的操作路由')
  assert.ok(partial.value.storageWarning.includes('1 个会话台账未读全'))
  const before = h.calls.length
  assert.ok((await h.request('task-action', { id: initial.value.tasks[0].id, action: 'stop' })).error)
  assert.equal(h.calls.length, before)
})
