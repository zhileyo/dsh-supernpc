// 宿主只加载此副作用脚本；原型渲染器隔离 CSS，不另打包宿主 React。
declare const __NPC_DOCUMENT__: string
declare const window: Window & {
  __ModuleLoader__: { load(module: { id: string; factory: (require: (name: string) => any) => any }): void }
}

window.__ModuleLoader__.load({
  id: 'dsh-supernpc',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    let lastSession: string | undefined
    const sourceListeners = new Set<(sid: string) => void>()
    const selectSource = (sid: string) => {
      if (lastSession === sid) return
      lastSession = sid
      for (const listener of sourceListeners) listener(sid)
    }
    const preferenceKey = 'dsh-supernpc-ui-appearance-v1'
    const legacyPreferenceKey = 'dsh-onenpc-ui-appearance-v1'
    async function command(ctx: any, sid: string, line: string) {
      const response = await ctx.remote.commands.execute(sid, line, [])
      if (!response.ok) throw new Error(response.error.message)
      if (response.value?.result.kind !== 'success') throw new Error(response.value?.result.text ?? '命令未受理')
      return response.value.result.text ?? ''
    }
    function Panel({ ctx }: { ctx: any }) {
      const frame = React.useRef(null as HTMLIFrameElement | null)
      const syncInsets = React.useRef(() => {})
      const channel = React.useMemo(() => crypto.randomUUID(), [])
      const source = React.useMemo(() => __NPC_DOCUMENT__.replaceAll('__NPC_CHANNEL__', channel), [channel])
      React.useEffect(() => {
        let disposed = false
        let lastInsets = ''
        const publishInsets = () => {
          const element = frame.current
          if (disposed || !element?.getBoundingClientRect) return
          const bounds = element.getBoundingClientRect()
          const style = window.getComputedStyle(element)
          // 宿主合同从 frame 左缘计量；扣除面板已经获得的列偏移。
          let root: Element | null = element.parentElement
          const clearance = style.getPropertyValue('--dsh-frame-leading-clearance')
          while (root?.parentElement && window.getComputedStyle(root.parentElement)
            .getPropertyValue('--dsh-frame-leading-clearance') === clearance) root = root.parentElement
          const origin = root?.getBoundingClientRect() ?? { left: 0, top: 0 }
          const seat = root?.querySelector('[data-shell-leading]')?.getBoundingClientRect()
          const length = (name: string) => Math.max(0, parseFloat(style.getPropertyValue(name)) || 0)
          const value = {
            leading: Math.max(0, length('--dsh-frame-leading-clearance') - Math.max(0, bounds.left - origin.left)),
            top: Math.max(0, length('--dsh-frame-top-clearance') - Math.max(0, bounds.top - origin.top), (seat?.bottom ?? bounds.top) - bounds.top),
          }
          const identity = JSON.stringify(value)
          if (identity === lastInsets) return
          lastInsets = identity
          element.contentWindow?.postMessage({ channel, type: 'frame-insets', value }, '*')
        }
        syncInsets.current = () => { lastInsets = ''; publishInsets() }
        const publishSource = (sid: string) => {
          if (!disposed) frame.current?.contentWindow?.postMessage({ channel, type: 'court-source', value: { sessionId: sid } }, '*')
        }
        sourceListeners.add(publishSource)
        const owners = new Map<string, string>()
        const requests = new Set<string>()
        const pages = new Map<string, { items: any[]; nextCursor: string | null; eventCursor: string; count: number; error: string }>()
        let reading = Promise.resolve()
        const roots = () => {
          const catalog = ctx.sessions.list.getSnapshot()
          return catalog.ids.filter((id: string) => !id.startsWith('npc-')
            && !catalog.byId[id].parentId && catalog.byId[id].origin !== 'subagent')
        }
        const projects = () => ctx.workspaces.list.getSnapshot().items.map((p: any) =>
          ({ id: p.workspaceId, name: p.title, path: p.path }))
        const preferredProject = () => {
          const session = lastSession && ctx.sessions.list.getSnapshot().byId[lastSession]
          return projects().find((p: any) => p.path === session?.cwd)?.id ?? ''
        }
        async function context() {
          const ids = roots()
          const courtSid = lastSession && ids.includes(lastSession) ? lastSession : ids[0]
          const courtCwd = courtSid && ctx.sessions.list.getSnapshot().byId[courtSid]?.cwd
          const workspaces = ctx.workspaces.list.getSnapshot().items
          const courtProject = courtSid ? workspaces.find((p: any) => p.sessionIds?.includes(courtSid))
            ?? (typeof courtCwd === 'string' && courtCwd ? workspaces.find((p: any) => p.path === courtCwd) : undefined) : undefined
          const courtContext = {
            sessionId: courtSid ?? '',
            projectName: typeof courtProject?.title === 'string' ? courtProject.title : '',
            cwd: typeof courtProject?.path === 'string' ? courtProject.path : '',
          }
          const value = courtSid ? JSON.parse(await command(ctx, courtSid, '/npc-board context')) : {}
          return { ...value, projects: projects(), defaultProjectId: preferredProject(), courtContext }
        }
        function projectTask(task: any, sid: string) {
          const project = projects().find((p: any) => p.path === ctx.sessions.list.getSnapshot().byId[sid]?.cwd)
          return { ...task, projectId: project?.id ?? '', projectName: project?.name ?? '未归属项目' }
        }
        async function readPage(sid: string, cursor?: string) {
          return JSON.parse(await command(ctx, sid, `/npc-board summaries ${JSON.stringify({ limit: 50, ...(cursor ? { cursor } : {}) })}`))
        }
        async function reload(sid: string, count = 1) {
          let cursor: string | undefined
          const items = new Map<string, any>()
          let page: any
          let eventCursor = ''
          let loaded = 0
          do {
            page = await readPage(sid, cursor)
            if (!loaded) eventCursor = page.eventCursor
            for (const task of page.items) {
              if (task.sessionId !== sid) throw new Error('摘要归属会话不符')
              items.set(task.id, task)
            }
            cursor = page.nextCursor ?? undefined
            loaded++
          } while (cursor && loaded < count)
          pages.set(sid, { items: [...items.values()], nextCursor: page.nextCursor, eventCursor, count: loaded, error: '' })
        }
        async function summaries(action: string) {
          const ids = roots()
          for (const sid of pages.keys()) if (!ids.includes(sid)) pages.delete(sid)
          for (const [id, sid] of owners) if (!ids.includes(sid)) owners.delete(id)
          // 游标属于来源会话；只在客户端汇总，不扩大命令端的读取权限。
          for (let i = 0; i < ids.length; i += 4) {
            await Promise.all(ids.slice(i, i + 4).map(async (sid: string) => {
              const previous = pages.get(sid)
              try {
                if (!previous || previous.error || action === 'summaries') await reload(sid, previous?.count)
                else if (action === 'more-tasks' && previous.nextCursor) {
                  const page = await readPage(sid, previous.nextCursor)
                  for (const task of page.items) if (task.sessionId !== sid) throw new Error('摘要归属会话不符')
                  const items = new Map(previous.items.map(t => [t.id, t]))
                  page.items.forEach((t: any) => items.set(t.id, t))
                  pages.set(sid, { ...previous, items: [...items.values()], nextCursor: page.nextCursor, count: previous.count + 1 })
                } else if (action === 'changes') {
                  let cursor = previous.eventCursor
                  let changed = false
                  let page: any
                  // 一次刷新最多消费十页；未消费完的事件留给下次，不丢检查点。
                  for (let n = 0; n < 10; n++) {
                    page = JSON.parse(await command(ctx, sid, `/npc-board changes ${JSON.stringify({ cursor, limit: 100 })}`))
                    changed ||= page.items.length > 0
                    cursor = page.cursor
                    if (!page.hasMore) break
                  }
                  if (changed) await reload(sid, previous.count)
                  else pages.set(sid, { ...previous, eventCursor: cursor })
                }
              } catch (error) {
                pages.set(sid, { ...(previous ?? { items: [], nextCursor: null, eventCursor: '', count: 1 }),
                  error: error instanceof Error ? error.message : String(error) })
              }
            }))
          }
          const tasks: any[] = []
          const warnings: string[] = []
          for (const sid of roots()) {
            const page = pages.get(sid)
            if (!page) continue
            if (page.error) {
              warnings.push(page.error)
              for (const [id, owner] of owners) if (owner === sid) owners.delete(id)
            }
            for (const task of page.items) {
              if (!page.error) owners.set(task.id, sid)
              tasks.push(projectTask(task, sid))
            }
          }
          const loading = ctx.sessions.list.getSnapshot().phase === 'pending'
            || ctx.workspaces.list.getSnapshot().phase === 'pending'
          return {
            tasks, hasMore: [...pages.values()].some(p => !!p.nextCursor),
            projects: projects(), defaultProjectId: preferredProject(),
            storageWarning: warnings.length ? `${warnings.length} 个会话台账未读全：${warnings[0]}` : loading ? '正在读取项目与旨意…' : '',
          }
        }
        async function detail(id: string) {
          const owner = owners.get(id)
          if (owner && !roots().includes(owner)) throw new Error('旨意归属会话不可用，请刷新台账')
          // 深链接或刚受理的编号可能不在摘要首屏，仅以精确 id 查询可访问根会话。
          for (const sid of owner ? [owner] : roots()) {
            try {
              const task = JSON.parse(await command(ctx, sid, `/npc-board detail ${id}`))
              if (task.id !== id || task.sessionId !== sid || !roots().includes(sid)) throw new Error('详情归属会话不符')
              owners.set(id, sid)
              return projectTask(task, sid)
            } catch (error) { if (owner) throw error }
          }
          throw new Error('旨意不存在或归属会话不可用')
        }
        const receive = async (event: MessageEvent) => {
          if (event.source !== frame.current?.contentWindow || event.data?.channel !== channel) return
          const { id, action, payload } = event.data
          if (typeof id !== 'string' || requests.has(id)) return
          requests.add(id)
          const target = event.source as Window
          try {
            let value: any
            if (action === 'frame-insets') {
              syncInsets.current()
              value = true
            } else if (action === 'copy-text') {
              if (typeof payload?.text !== 'string' || !payload.text.trim()) throw new Error('复制正文无效')
              await navigator.clipboard.writeText(payload.text)
              value = true
            } else if (action === 'appearance') {
              try { value = JSON.parse(localStorage.getItem(preferenceKey) ?? localStorage.getItem(legacyPreferenceKey) ?? 'null') } catch {}
              value ??= { design: 'paper', layout: 'recommended', theme: 'light' }
            } else if (action === 'save-appearance') {
              if (!['paper', 'celadon', 'inkstone'].includes(payload?.design)
                || !['recommended', 'canvas'].includes(payload?.layout)
                || !['light', 'dark'].includes(payload?.theme)) throw new Error('外观选项无效')
              localStorage.setItem(preferenceKey, JSON.stringify({ design: payload.design, layout: payload.layout, theme: payload.theme }))
              value = true
            } else {
              if (['summaries', 'changes', 'more-tasks'].includes(action)) {
                const job = reading.then(() => summaries(action))
                reading = job.then(() => {}, () => {})
                value = await job
              } else if (action === 'context') value = await context()
              else if (action === 'role-config' || action === 'save-role-config') {
                if (!payload || typeof payload.roleId !== 'string') throw new Error('角色配置参数无效')
                const ids = roots()
                const sid = payload.sessionId ?? (lastSession && ids.includes(lastSession) ? lastSession : ids[0])
                if (!sid || !ids.includes(sid)) throw new Error('请先打开一个来源会话，再配置承办官')
                const fields = action === 'save-role-config'
                  ? { roleId: payload.roleId, fields: payload.fields, expectedRevision: payload.expectedRevision }
                  : { roleId: payload.roleId }
                const text = JSON.stringify(fields)
                value = JSON.parse(await command(ctx, sid, `/npc-board ${action} ${text}`))
                selectSource(sid)
              }
              else if (action === 'export-audit') {
                const events: any[] = []
                for (const sid of roots()) {
                  let cursor: string | undefined
                  const seen = new Set<string>()
                  const exported = new Set<string>()
                  do {
                    const page = await readPage(sid, cursor)
                    for (const summary of page.items) {
                      if (summary.sessionId !== sid) throw new Error('导出摘要归属会话不符')
                      if (exported.has(summary.id)) continue
                      const archive = JSON.parse(await command(ctx, sid, `/npc-board export ${summary.id}`))
                      if (archive.task?.sessionId !== sid || archive.task?.id !== summary.id) throw new Error('导出旨意归属不符')
                      events.push(...archive.events)
                      exported.add(summary.id)
                    }
                    cursor = page.nextCursor ?? undefined
                    if (cursor && seen.has(cursor)) throw new Error('导出分页游标重复，不能保存不完整档案')
                    if (cursor) seen.add(cursor)
                  } while (cursor)
                }
                value = events
              }
              else if (action === 'detail' || action === 'audit' || action === 'export-task') {
                if (typeof payload?.id !== 'string' || !/^[0-9a-f-]{36}$/i.test(payload.id)) throw new Error('旨意编号无效')
                if (action === 'detail') value = await detail(payload.id)
                else {
                  const sid = owners.get(payload.id)
                  if (!sid || !roots().includes(sid)) throw new Error('旨意归属会话不可用，请刷新台账')
                  if (action === 'export-task') {
                    value = JSON.parse(await command(ctx, sid, `/npc-board export ${payload.id}`))
                    if (value.task?.sessionId !== sid || value.task?.id !== payload.id) throw new Error('导出旨意归属不符')
                  } else {
                    if (payload.cursor !== undefined && (typeof payload.cursor !== 'string' || payload.cursor.length > 8192)) throw new Error('审计游标无效')
                    value = JSON.parse(await command(ctx, sid, `/npc-board audit ${payload.id} ${JSON.stringify({ cursor: payload.cursor, limit: 100 })}`))
                  }
                }
              }
              else if (action === 'create') {
                if (typeof payload?.text !== 'string' || !payload.text.trim()
                  || !['中书令', '尚书令', '门下侍中', '工部尚书', '刑部尚书', '户部尚书', '兵部尚书', '礼部尚书', '吏部尚书', '太史令', '御史台', '翰林学士'].includes(payload.role)) throw new Error('旨意或承旨官无效')
                if (payload.requestedGrade !== undefined && !['S0', 'S1', 'M', 'L', 'XL'].includes(payload.requestedGrade)) throw new Error('下旨品级无效')
                const project = projects().find((p: any) => p.id === payload.projectId)
                if (!project) throw new Error('请选择可用项目')
                const current = lastSession && roots().includes(lastSession)
                  && ctx.sessions.list.getSnapshot().byId[lastSession]?.cwd === project.path ? lastSession : undefined
                const sid = current ?? await ctx.sessions.create({ workspaceId: project.id })
                const result = await command(ctx, sid, `/npc-board create ${JSON.stringify({ role: payload.role, text: payload.text, requestedGrade: payload.requestedGrade })}`)
                value = result.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i)?.[0]
                if (!value) throw new Error('宿主未返回旨意编号，请查阅会话回执')
                owners.set(value, sid)
                selectSource(sid)
              } else if (action === 'knowledge') {
                if (!['list', 'search', 'propose', 'get', 'review', 'approve'].includes(payload?.action)
                  || typeof payload.taskId !== 'string' || !/^[0-9a-f-]{36}$/i.test(payload.taskId)) throw new Error('经验操作无效')
                const sid = owners.get(payload.taskId)
                if (!sid || !roots().includes(sid)) throw new Error('旨意归属会话不可用，请刷新台账')
                const candidateAction = ['get', 'review', 'approve'].includes(payload.action)
                const id = candidateAction ? payload.candidateId : payload.taskId
                if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/i.test(id)) throw new Error('经验候选编号无效')
                const fields = JSON.stringify(payload.options ?? {})
                value = JSON.parse(await command(ctx, sid, `/npc-knowledge ${payload.action} ${id} ${fields}`))
              } else if (action === 'task-action') {
                if (!['stop', 'resume', 'cancel', 'archive', 'observed', 'reconcile', 'criteria', 'budget', 'grade', 'revise', 'notify'].includes(payload?.action)
                  || typeof payload.id !== 'string' || !/^[0-9a-f-]{36}$/i.test(payload.id)) throw new Error('办旨操作无效')
                const sid = owners.get(payload.id)
                if (!sid || !roots().includes(sid)) throw new Error('旨意归属会话不可用，请刷新台账')
                const fields = ['criteria', 'budget', 'grade', 'revise'].includes(payload.action) ? JSON.stringify(payload.options ?? {}) : ''
                value = JSON.parse(await command(ctx, sid, `/npc-board ${payload.action} ${payload.id}${fields ? ` ${fields}` : ''}`))
              } else if (action === 'metrics') {
                if (!payload || Array.isArray(payload) || typeof payload !== 'object'
                  || Object.keys(payload).some(key => !['from', 'to'].includes(key))) throw new Error('统计窗口无效')
                value = []
                for (const sid of roots()) {
                  const result = JSON.parse(await command(ctx, sid, `/npc-board metrics ${JSON.stringify(payload)}`))
                  if (result.sessionId !== sid) throw new Error('统计归属会话不符')
                  value.push(result)
                }
              } else if (action === 'court') {
                const act = typeof payload?.action === 'string' ? payload.action : ''
                if (!['view', 'start', 'advance', 'auto', 'cancel', 'say', 'conclude', 'markdown', 'fate'].includes(act)) throw new Error('朝议操作无效')
                const ids = roots()
                const sid = payload?.sourceSessionId ?? (lastSession && ids.includes(lastSession) ? lastSession : ids[0])
                if (typeof sid !== 'string' || !ids.includes(sid)) throw new Error('朝议来源会话不可用')
                if (!sid) throw new Error('请先打开一个会话，朝议需要借该会话的模型')
                value = JSON.parse(await command(ctx, sid, `/npc-court ${act} ${JSON.stringify(payload?.payload ?? {})}`))
              } else if (action === 'morning') {
                const act = payload?.action === 'refresh' ? 'refresh' : 'view'
                const sid = lastSession && roots().includes(lastSession) ? lastSession : roots()[0]
                if (!sid) throw new Error('请先打开一个会话，朝报采集需要宿主会话执行')
                value = JSON.parse(await command(ctx, sid, `/npc-morning ${act}`))
                lastSession = sid
              } else throw new Error('界面请求不受支持')
            }
            if (!disposed) target.postMessage({ channel, id, value }, '*')
          } catch (e) {
            if (!disposed) {
              const message = e instanceof Error ? e.message : String(e)
              target.postMessage({ channel, id, error: message }, '*')
            }
          } finally { requests.delete(id) }
        }
        window.addEventListener('message', receive)
        window.addEventListener('resize', publishInsets)
        const resize = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(publishInsets)
        const mutation = typeof MutationObserver === 'undefined' ? undefined : new MutationObserver(publishInsets)
        if (frame.current && resize) resize.observe(frame.current)
        for (let ancestor = frame.current?.parentElement; ancestor; ancestor = ancestor.parentElement) {
          mutation?.observe(ancestor, { attributes: true, childList: true, attributeFilter: ['class', 'style', 'data-sidebar-collapsed', 'data-sidebar-drawer', 'data-fullscreen', 'data-platform'] })
        }
        publishInsets()
        return () => {
          disposed = true
          syncInsets.current = () => {}
          sourceListeners.delete(publishSource)
          resize?.disconnect()
          mutation?.disconnect()
          window.removeEventListener('resize', publishInsets)
          window.removeEventListener('message', receive)
        }
      }, [channel])
      return h('div', { style: { height: '100%', minHeight: 0, display: 'flex', flexDirection: 'column' } },
        h('iframe', { key: channel, ref: frame, title: '三省六部', srcDoc: source,
          onLoad: () => syncInsets.current(),
          sandbox: 'allow-scripts allow-forms allow-downloads allow-popups allow-popups-to-escape-sandbox', style: { width: '100%', flex: 1, minHeight: 0, border: 0 } }))
    }
    return {
      inject: ['slots', 'layout', 'remote', 'remote.commands', 'sessions', 'workspaces'],
      apply(ctx: any) {
        ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: 'dsh-supernpc' }, () => h(Panel, { ctx })))
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({ name: 'sidebar.panellist', id: 'dsh-supernpc', label: '三省六部', order: 30 }, () => h('span', { 'aria-hidden': true }, '令')))
        ctx.slots.inject('conversation.input.left', () => ctx.slots.register({ name: 'conversation.input.left', id: 'dsh-supernpc' }, (props: any) =>
          h('button', { onClick: () => {
            selectSource(props.sessionId)
            ctx.layout.selectPanel('dsh-supernpc')
          } }, '召 NPC')))
      },
    }
  },
})
