(() => {
  const { icon, esc } = NPCShared
  const recordTime = value => value && Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleString('zh-CN', { hour12: false }) : value || '日期缺失'
  const statusText = info => `<span class="status-label status-${info.tone}">${esc(info.label)}</span>`
  const acceptanceStatus = a => NPCStatus.get('acceptance', a.state)
  // 只替换固定界面文案，不改原始旨意、公文、产物或内部状态/动作名。
  const courtCopy = {
    '任务看板': '旨意看板', '任务详情': '旨意详情', '任务详情栏目': '旨意详情栏目', '朝廷编成': '文武百官',
    '审计台账': '起居注', '执行设置': '朝廷设置', '任务台账': '诏令簿',
    '下达新任务': '下旨', '受理任务': '颁旨开办', '任务需求': '旨意',
    '入口角色': '承旨官', '委托': '下旨', '原始需求': '旨意原文',
    '验收清单': '验收条陈', '办理流程': '办旨流程', '查看办理流程': '查看办旨流程',
    '恢复办理': '续办', '恢复自动办理': '复旨续办', '查看恢复条件': '查看续办条件',
    '叫停任务': '暂缓', '调整档位': '调整旨意品级', '调整任务档位': '调整旨意品级',
    '目标档位': '旨意品级', '保存档位': '改定品级',
    '取消任务': '撤旨', '取消当前任务？': '撤回此道旨意？', '确认取消': '确认撤旨',
    '继续保留': '保留旨意', '取消': '返回', '归档': '封存', '取消归档': '启封',
    '查看归档': '查看封存', '已停机': NPCStatus.get('task', 'stopped').label, '已交付': NPCStatus.get('task', 'delivered').label, '待办理': NPCStatus.get('task', 'queued').label, '办理中': NPCStatus.get('task', 'running').label,
    '搜索任务': '检索旨意', '搜索任务号、需求或角色': '检索旨意号、旨意或承旨官',
    '正在办理': NPCStatus.get('task', 'running').label, '需要处理': '待裁事项', '异常优先': '待裁优先',
    '流程与节点': '办旨进程', '交付报告': '交旨回奏', '最终交付报告': '交旨回奏',
    '还没有最终交付报告': '尚无交旨回奏', '审计记录': '起居记录', '最近动作': '近日记事',
    '导出审计': '导出起居注', '导出任务档案': '导出旨意档案', '下载报告': '下载回奏',
    'DELIVERY RECORD': '交旨留档', 'EVERY ACTION HAS A TRACE': '起居留痕',
    'ONE NPC, THE RIGHT TEAM': '按需编成', 'ENVIRONMENT & BOUNDARIES': '环境与边界',
    '待实现': '尚未独立承旨',
    '产物与验证': '成果与核验', '公文原文': '诏奏原文', '执行记录': '办差记录',
    '原型设置已保存，不影响真实宿主': '朝廷设置已保存，仅用于原型演示',
    '没有匹配的归档任务': '暂无匹配的封存旨意', '没有匹配的任务': '暂无匹配的旨意',
    '尝试调整搜索条件，或下达一个新任务。': '可调整检索条件，或另下一道旨意。',
    '归档仅隐藏任务，保留状态与证据': '封存仅隐藏旨意，保留状态与证据',
    '取消后不再自动办理。已有产物与历史审计仍保留。': '撤旨后不再办理，已有成果与起居记录仍保留。'
  }
  function courtWording(root) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
    while (walker.nextNode()) {
      const node = walker.currentNode
      if (node.parentElement.closest('pre,textarea,.document,[data-original],.requirement p,.task-title,.detail-heading h1,.round-heading,.report > p')) continue
      const key = node.textContent.trim()
      if (courtCopy[key]) node.textContent = node.textContent.replace(key, courtCopy[key])
      else if (node.parentElement.matches('.eyebrow')) node.textContent = node.textContent.replace('TASK DOSSIER /', '旨意奏卷 /')
    }
    root.querySelectorAll('[aria-label],[placeholder]').forEach(el => {
      for (const attr of ['aria-label', 'placeholder']) {
        const text = el.getAttribute(attr)
        if (courtCopy[text]) el.setAttribute(attr, courtCopy[text])
      }
    })
  }
  const nodeStates = Object.fromEntries(Object.entries(NPCStatus.catalog.node).map(([key, value]) => [key, value.label]))
  const state = { data: NPCAPI.read() || { tasks: [], audit: [], settings: { theme: 'light' } }, route: 'tasks', taskId: '', taskOverview: false, boardId: new URLSearchParams(location.search).get('focus') || '', folds: {}, filter: 'all', query: '', detailTab: 'flow', drawerTab: 'input', drawer: null, modal: null, busy: false, roleFilter: 'all' }
  let returnFocus
  let overlayEpoch = 0
  let taskDetailReturn
  let taskDetailTab = 'overview'
  let intakeReceipt = null
  const taskDetailScroll = new Map()
  const settingsScroll = new Map()
  const scrollPositions = new Map()
  let composing = null
  let pendingRender = false
  const pointers = new Set()
  let searchTimer
  let renderedRoute = ''
  let rendering = false
  let pendingBoardNavigation = null
  let boardListReturn = null
  state.project = 'all'
  state.taskLimit = 50
  state.auditFilter = { query: '', from: '', to: '' }
  state.auditLimit = 100
  const disclosureStates = new Map()
  const pendingScrollReset = new Set()
  const $ = id => document.getElementById(id)
  const taskById = id => state.data.tasks.find(t => t.id === id)
  const badge = t => {
    const info = NPCStatus.get('task', t.status)
    return `<span class="badge ${info.tone}"><span class="dot"></span>${esc(info.label)}</span>`
  }
  const button = (action, text, glyph = '', cls = 'secondary', attrs = '') => {
    const reason = window.NPCUI?.unavailableReason?.(action, attrs)
    return `<button class="button ${cls}" data-action="${action}" ${attrs}${window.NPCUI?.buttonAttrs(action, attrs) || ''}>${glyph ? icon(glyph) : ''}${text}</button>${reason ? `<span class="unavailable-reason">${esc(reason)}</span>` : ''}`
  }
  function hydrateIcons() { document.querySelectorAll('[data-icon]').forEach(el => { el.innerHTML = icon(el.dataset.icon) }) }
  function toast(text, options) { NPCShared.toast(courtCopy[text] || text, options) }
  function progress(t) {
    const nodes = t.rounds.at(-1).nodes
    return { done: nodes.filter(n => n.state === 'done').length, total: nodes.length }
  }
  function scrollAreas() {
    const view = $('view')
    return [view, ...view.querySelectorAll('[data-scroll]')]
  }
  function disclosureEntries(root, scope) {
    const pairs = [...root.querySelectorAll('details')].map(el => {
      const summary = el.querySelector(':scope > summary')
      return [el, `${scope}/${el.dataset.fold || NPCFocus.identity(summary)}`]
    })
    return pairs.filter(([, key]) => pairs.filter(([, other]) => key === other).length === 1)
  }
  function rememberDisclosures(root, scope) {
    disclosureEntries(root, scope).forEach(([el, key]) => {
      disclosureStates.set(key, { open: el.open, scroll: [...el.querySelectorAll('pre')].map(pre => ({ top: pre.scrollTop, left: pre.scrollLeft })) })
    })
  }
  function restoreDisclosures(root, scope) {
    disclosureEntries(root, scope).forEach(([el, key]) => {
      const saved = disclosureStates.get(key)
      if (!saved) return
      el.open = saved.open
      el.querySelectorAll('pre').forEach((pre, i) => {
        pre.scrollTop = saved.scroll[i]?.top || 0
        pre.scrollLeft = saved.scroll[i]?.left || 0
      })
    })
  }
  function decorateProjects(root, task) {
    if (!task) return
    root.querySelectorAll('.rec-meta,.heading-meta,.task-dossier-meta').forEach(el => {
      if (!el.querySelector('.project-label')) el.insertAdjacentHTML('beforeend', NPCShared.project(task))
    })
  }
  function prepareArtifactIdentity(root, node, context, scope) {
    const artifacts = [
      ...(node.artifacts || []).map(a => ({ ...a, owner: node.id, version: node.version })),
      ...(context.dependencies || []).flatMap(n => (n.artifacts || []).map(a => ({ ...a, owner: n.id, version: n.version }))),
    ]
    root.querySelectorAll('details.artifact').forEach(el => {
      const summary = el.querySelector(':scope > summary')?.textContent || ''
      const heading = el.closest('.document')?.querySelector(':scope > div')?.textContent || ''
      const matches = artifacts.filter(a => summary.includes(a.name) && (!heading || heading.includes(a.owner) || heading.includes(a.version)))
      if (matches.length === 1) {
        const a = matches[0]
        el.dataset.focusScope = `${scope}/artifact/${a.owner}/${a.version}/${a.id || a.name}`
      }
    })
  }
  function render(resetScroll = []) {
    if (composing?.isConnected || pointers.size) {
      pendingRender = true
      resetScroll.forEach(key => pendingScrollReset.add(key))
      return
    }
    if (rendering) {
      queueMicrotask(() => render(resetScroll))
      return
    }
    rendering = true
    try {
    scrollAreas().forEach(el => {
      if (el.dataset.scroll) scrollPositions.set(el.dataset.scroll, { top: el.scrollTop, left: el.scrollLeft })
    })
    resetScroll.forEach(key => scrollPositions.delete(key))
    $('view').querySelectorAll('details[data-fold]').forEach(el => { state.folds[el.dataset.fold] = el.open })
    const focus = NPCFocus.capture($('view'))
    const focusedSummaryId = focus?.el.id === 'board-summary'
      ? $('view').querySelector('[data-action="board-focus"][aria-pressed="true"]')?.dataset.id : null
    state.data = NPCAPI.read() ?? state.data
    state.data.tasks = state.data.tasks || []
    state.data.audit = state.data.audit || []
    state.data.settings = state.data.settings || { theme: 'light' }
    document.body.dataset.theme = state.modal === 'settings' && window.NPCVariants?.currentAppearance
      ? NPCVariants.currentAppearance().theme : state.data.settings.theme
    const viewKind = state.route === 'tasks' ? state.taskId && taskById(state.taskId) ? 'dossier' : 'board' : state.route
    document.body.dataset.view = viewKind
    $('view').dataset.scroll = `view-${viewKind}-${state.taskId}`
    document.querySelectorAll('[data-nav]').forEach(el => {
      const active = el.dataset.nav === state.route
      if (active) el.setAttribute('aria-current', 'page'); else el.removeAttribute('aria-current')
    })
    $('page-label').textContent = { tasks: state.taskId ? state.taskOverview ? '事项概览' : '任务详情' : '任务看板', court: '朝堂议政', morning: '天下要闻', roles: '朝廷编成', audit: '审计台账' }[state.route]
    const controls = [...$('view').querySelectorAll('#task-search,#project-filter,[data-audit-filter]')]
    const routeKey = `${viewKind}/${state.taskId}`
    const firstEntry = renderedRoute !== routeKey
    rememberDisclosures($('view'), renderedRoute)
    const issue = state.data.storageWarning || state.data.contextWarning
    NPCMorning.syncRoute(state.route === 'morning')
    $('view').innerHTML = (state.routeError ? `<div class="alert-banner" role="alert">${esc(state.routeError.message)}${button('retry-detail', '重试查阅奏卷', '', 'secondary', `data-id="${esc(state.routeError.id)}"`)}</div>` : '') + (issue && NPCAPI.retryBoard ? `<div class="alert-banner" role="alert">${esc(issue)}${button('retry-board', '重试查账', '', 'secondary')}</div>` : '') + (state.route === 'tasks' ? state.taskId && taskById(state.taskId) ? detail(taskById(state.taskId)) : board() : state.route === 'court' ? NPCCourt.page() : state.route === 'morning' ? NPCMorning.page() : state.route === 'roles' ? roles() : auditPage())
    controls.forEach(control => {
      const next = control.id ? $(control.id) : null
      if (next && next.tagName === control.tagName) {
        if (control.tagName === 'SELECT') control.innerHTML = next.innerHTML
        control.value = next.value
        next.replaceWith(control)
      }
    })
    if (!firstEntry) $('view').querySelectorAll('.reveal').forEach(el => { el.style.animation = 'none' })
    renderedRoute = routeKey
    decorateProjects($('view'), taskById(state.taskId || state.boardId) || state.data.tasks.find(t => $('board-summary')?.textContent.includes(t.title)))
    restoreDisclosures($('view'), routeKey)
    document.querySelector('[data-nav][aria-current="page"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    // 朝议与朝报模块在自己的动作完成后请求重绘，不复制路由与台账状态。
    window.NPCAppRender = render
    scrollAreas().forEach(el => {
      const position = scrollPositions.get(el.dataset.scroll)
      el.scrollTop = position?.top || 0
      el.scrollLeft = position?.left || 0
    })
    hydrateIcons()
    courtWording($('view'))
    courtWording($('page-label'))
    window.NPCCourt?.syncOverlay(state.route === 'court')
    if ($('overlay-root').querySelector('.settings-detail-panel')) {
      const sources = $('morning-sources')
      if (sources) {
        const next = settingsSources()
        for (const name of ['role', 'aria-labelledby', 'tabindex', 'hidden']) {
          if (sources.hasAttribute(name)) next.setAttribute(name, sources.getAttribute(name))
        }
        sources.replaceWith(next)
      }
    } else if (state.drawer) {
      const d = state.drawer
      drawNode(d.taskId, d.nodeId, d.roundNumber, true)
    } else if ($('overlay-root').querySelector('.task-detail-panel')) {
      const panel = $('overlay-root').querySelector('.task-detail-panel')
      taskDetailScroll.set(taskDetailTab, panel.querySelector('.drawer-body').scrollTop)
      taskDetail(panel.dataset.task, true)
    }
    NPCFocus.restore(focus, $('view'))
    // 摘要加载完成会由 section 换成 header；仅同一道旨意保留概览焦点。
    if (focusedSummaryId && focusedSummaryId === $('view').querySelector('[data-action="board-focus"][aria-pressed="true"]')?.dataset.id) {
      $('board-summary')?.focus({ preventScroll: true })
    }
    restoreBoardNavigation()
    schedulePickerPosition()
    } finally { rendering = false }
  }
  function restoreBoardNavigation() {
    const request = pendingBoardNavigation
    if (!request) return
    pendingBoardNavigation = null
    if (state.route !== 'tasks' || state.taskId || request.kind === 'summary' && state.boardId !== request.id) return
    // 用户已自行滚动或转移焦点时，迟到的正文不能再带动页面。
    if (request.applied && ($('view').scrollTop !== request.top || document.activeElement?.id !== request.target)) return
    const row = [...$('view').querySelectorAll('[data-action="board-focus"]')].find(el => el.dataset.id === request.id)
    if (!row) return
    const preview = $('view').querySelector('.rec-preview')
    const inbox = $('view').querySelector('.rec-inbox')
    const stacked = preview && inbox && preview.getBoundingClientRect().top >= inbox.getBoundingClientRect().bottom - 1
    if (request.kind === 'list') {
      row.focus({ preventScroll: true })
      if (stacked && boardListReturn?.id === request.id) {
        $('view').scrollTop = boardListReturn.top
        $('view').scrollLeft = boardListReturn.left
      } else row.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    } else {
      $(request.target)?.focus({ preventScroll: true })
      if (stacked) preview.scrollIntoView({ block: 'start', inline: 'nearest', behavior: 'instant' })
      const task = taskById(request.id)
      if (task?.summaryOnly && !task.detailError) {
        request.applied = true
        request.top = $('view').scrollTop
        pendingBoardNavigation = request
      }
    }
  }
  function taskNavigationRows() {
    const matches = state.data.tasks.filter(t => NPCCollection.taskMatches(t, state.query, state.project))
    const pool = matches.filter(t => !t.archived)
    const archived = matches.filter(t => t.archived)
    let rows = state.filter === 'archived' ? archived : pool
    if (!['all', 'archived'].includes(state.filter)) rows = rows.filter(t => state.filter === 'active' ? ['running', 'queued'].includes(t.status) && !needsRuling(t) : state.filter === 'stopped' ? needsRuling(t) : t.status === state.filter)
    return rows.sort(NPCTaskOrder.compare)
  }
  function board() {
    const matches = state.data.tasks.filter(t => NPCCollection.taskMatches(t, state.query, state.project))
    const pool = matches.filter(t => !t.archived)
    const archived = matches.filter(t => t.archived)
    const counts = { all: pool.length, active: pool.filter(t => ['running', 'queued'].includes(t.status) && !needsRuling(t)).length, stopped: pool.filter(needsRuling).length, delivered: pool.filter(t => t.status === 'delivered').length, archived: archived.length }
    let rows = taskNavigationRows()
    const total = rows.length
    rows = rows.slice(0, state.taskLimit)
    const selected = rows.find(t => t.id === state.boardId) || rows[0]
    ensureDetail(selected)
    const collectionFooter = () => {
      const more = rows.length < total || state.data.hasMore
      const boundary = NPCAPI.moreTasks && (state.query || state.filter !== 'all' || state.project !== 'all' || state.data.hasMore)
      if (!more && !boundary) return ''
      return `<div class="collection-footer" role="status">${more ? `已展示 ${rows.length}/${total} 道${state.data.hasMore ? '，尚有摘要未读' : ''}${button('more-tasks', '再看 50 道', 'plus', 'secondary')}` : ''}${boundary ? '<details class="collection-scope"><summary>检索范围</summary><span class="small">筛选与计数仅覆盖已加载摘要；正文检索仅覆盖已查阅奏卷。</span></details>' : ''}</div>`
    }
    return NPCVariants.board({ data: state.data, rows, counts, boardId: state.boardId, folds: state.folds, filter: state.filter, query: state.query }, { icon, esc, button, badge, progress, nodeStates, flow, flowDiagram, report, auditList, boardFilters, needsRuling, collectionFooter })
  }
  function needsRuling(t) { return t.status === 'stopped' || t.status === 'queued' && !!t.stop }
  function availableProjects() {
    const projects = new Map((state.data.projects || []).map(p => [p.id, p.name]))
    state.data.tasks.forEach(t => { if (t.projectId && !projects.has(t.projectId)) projects.set(t.projectId, t.projectName || t.projectId) })
    return projects
  }
  function boardFilters(s, compact = false, search = '') {
    const tabs = `<div class="segmented${compact ? ' rec-filter-tabs' : ''}" aria-label="旨意分类">${[['all', '全部'], ['active', '在办 / 待奉行'], ['stopped', '待裁'], ['delivered', '交旨'], ['archived', '封存']].map(([key, label]) => `<button data-action="filter" data-value="${key}" class="${s.filter === key ? 'active' : ''}" aria-pressed="${s.filter === key}"${compact && key === 'active' ? ` title="在办与待奉行" aria-label="在办与待奉行 ${s.counts[key]} 道"` : ''}>${compact && key === 'active' ? '在办' : label}<span class="filter-count mono${s.counts[key] === 0 ? ' is-zero' : ''}">${s.counts[key]}</span></button>`).join('')}</div>`
    const field = `<div class="search-field">${search}${projectFilterButton()}</div>`
    return compact ? `${tabs}<div class="rec-tool-row">${field}</div>` : `${tabs}${field}`
  }
  function projectFilterButton() {
    const selected = state.project === 'all' ? '全部项目' : `已选 ${selectedProjects().length} 个项目`
    const expanded = $('project-filter-popup')?.matches(':popover-open') || false
    return `<button class="icon-button project-filter-trigger${state.project === 'all' ? '' : ' active'}" id="project-filter-trigger" data-action="project-picker" aria-label="按项目筛选：${esc(selected)}" title="按项目筛选：${esc(selected)}" aria-haspopup="dialog" aria-controls="project-filter-popup" aria-expanded="${expanded}">${icon('filter')}${state.project === 'all' ? '' : '<span class="project-filter-dot" aria-hidden="true"></span>'}</button>`
  }
  function selectedProjects() {
    const ids = [...availableProjects().keys()]
    return state.project === 'all' ? ids : ids.filter(id => (Array.isArray(state.project) ? state.project : [state.project]).includes(id))
  }
  function syncProjectPicker() {
    const popup = $('project-filter-popup')
    if (!popup) return
    const selected = selectedProjects()
    const count = availableProjects().size
    const all = popup.querySelector('[data-project-all]')
    all.checked = count > 0 && selected.length === count
    all.indeterminate = selected.length > 0 && selected.length < count
    popup.querySelector('[data-project-count]').textContent = `已选 ${selected.length}`
    const query = popup.querySelector('#project-filter-search').value.normalize('NFKC').trim().toLocaleLowerCase()
    let matches = 0
    popup.querySelectorAll('[data-project-row]').forEach(row => {
      const checkbox = row.querySelector('input')
      checkbox.checked = selected.includes(checkbox.value)
      row.hidden = !row.textContent.normalize('NFKC').toLocaleLowerCase().includes(query)
      if (!row.hidden) matches++
    })
    popup.querySelector('[data-project-empty]').hidden = matches > 0
  }
  function openProjectPicker(target) {
    let popup = $('project-filter-popup')
    if (popup?.matches(':popover-open')) { popup.hidePopover(); return }
    if (!popup) {
      popup = document.createElement('div')
      popup.id = 'project-filter-popup'
      popup.className = 'project-filter-popover'
      popup.setAttribute('popover', 'auto')
      popup.setAttribute('role', 'dialog')
      popup.setAttribute('aria-labelledby', 'project-filter-title')
      document.body.append(popup)
      pickerLayoutObserver.observe(popup)
    }
    const projects = [...availableProjects().keys()]
    popup.innerHTML = `<h3 id="project-filter-title">筛选项目</h3><div class="search-field">${icon('search')}<input id="project-filter-search" type="search" aria-label="查找项目名称" placeholder="查找项目"></div><label class="project-filter-all"><input type="checkbox" data-project-all><span>所有项目</span><small data-project-count></small></label><div class="project-filter-options">${projects.map(id => {
      const name = NPCShared.projectName(state.data.tasks.find(t => t.projectId === id) || { projectId: id }, state.data.projects || [])
      return `<label data-project-row title="${esc(name)}"><input type="checkbox" value="${esc(id)}" data-project-option><span data-original>${icon('folder')}${esc(name)}</span></label>`
    }).join('')}</div><p class="small" data-project-empty hidden>${projects.length ? '没有匹配的项目' : '暂无已记载的项目'}</p>`
    syncProjectPicker()
    popup.showPopover({ source: target })
    positionPicker(popup, target, 280, 'end')
    popup.querySelector('#project-filter-search').focus({ preventScroll: true })
  }
  function positionPicker(popup, target, preferredWidth, align = 'start') {
    const viewport = window.visualViewport
    const left = (viewport?.offsetLeft || 0) + 16
    const top = (viewport?.offsetTop || 0) + 16
    const right = left + (viewport?.width || window.innerWidth) - 32
    const bottom = top + (viewport?.height || window.innerHeight) - 32
    const width = Math.max(0, Math.min(preferredWidth, right - left))
    const rect = target.getBoundingClientRect()
    popup.style.width = `${width}px`
    popup.style.maxHeight = `${Math.max(0, Math.min(bottom - top, popup.id === 'project-filter-popup' ? 320 : Infinity))}px`
    popup.style.left = `${Math.max(left, Math.min(align === 'end' ? rect.right - width : rect.left, right - width))}px`
    const height = popup.offsetHeight
    const preferredTop = rect.bottom + 8 + height <= bottom ? rect.bottom + 8 : rect.top - height - 8
    popup.style.top = `${Math.max(top, Math.min(preferredTop, bottom - height))}px`
  }
  let pickerPositionFrame = 0
  function schedulePickerPosition() {
    if (pickerPositionFrame || !document.querySelector('#audit-date-popup:popover-open,#project-filter-popup:popover-open')) return
    pickerPositionFrame = requestAnimationFrame(() => {
      pickerPositionFrame = 0
      for (const [popupId, targetId, width, align] of [
        ['audit-date-popup', 'audit-date-trigger', 560, 'start'],
        ['project-filter-popup', 'project-filter-trigger', 280, 'end']
      ]) {
        const popup = $(popupId)
        if (!popup?.matches(':popover-open')) continue
        const target = $(targetId)
        if (target?.getClientRects().length) positionPicker(popup, target, width, align)
        else popup.hidePopover()
      }
    })
  }
  window.addEventListener('resize', schedulePickerPosition)
  window.visualViewport?.addEventListener('resize', schedulePickerPosition)
  window.visualViewport?.addEventListener('scroll', schedulePickerPosition)
  document.addEventListener('scroll', schedulePickerPosition, true)
  const pickerLayoutObserver = new ResizeObserver(schedulePickerPosition)
  pickerLayoutObserver.observe($('view'))
  pickerLayoutObserver.observe(document.querySelector('.topbar'))
  function selectProject(value, checked) {
    if (value === null) state.project = checked ? 'all' : []
    else {
      if (!availableProjects().has(value)) return
      const selected = new Set(selectedProjects())
      if (checked) selected.add(value); else selected.delete(value)
      state.project = [...selected]
    }
    state.taskLimit = 50
    state.auditLimit = 100
    syncProjectPicker()
    render(['inbox', 'audit-list'])
  }
  function detail(t) {
    if (t.summaryOnly) { ensureDetail(t); return NPCShared.pendingTask(t) }
    if (document.body.dataset.layout === 'recommended') return `<div class="detail-nav"><a href="${state.taskOverview ? '#tasks' : `#overview/${esc(t.id)}`}">${icon('back')}${state.taskOverview ? '返回朝务' : '返回概览'}</a><span class="mono small">${esc(t.id)} · ${state.taskOverview ? '事项概览' : '完整奏卷'}</span></div>${NPCRecommended.dossier(t, { data: state.data, folds: state.folds }, { icon, esc, button, badge, flow, report, auditList }, !state.taskOverview)}`
    const p = progress(t)
    return `<div class="detail-nav"><a href="#tasks">${icon('back')}任务看板</a><span class="mono small">${t.id} / ${esc(t.origin)}</span></div>
      <section class="detail-heading reveal"><div><div class="eyebrow">TASK DOSSIER / ${esc(t.tier)}</div><h1>${esc(t.title)}</h1><div class="heading-meta">${badge(t)}<span>${icon('users')}${esc(t.role)}统筹</span><span>${icon('branch')}${esc(t.branch)}</span></div></div><div class="detail-actions">${NPCRecommended.decisionAction(t, { esc, button })}${NPCRecommended.dossierActions(t, { esc, button })}</div></section>
      ${t.stop ? `<section class="stop-banner reveal"><div class="stop-icon">${icon('alert')}</div><div><span class="eyebrow">停止原因 · ${t.stop.kind === 'restart' ? '状态待核' : '尚未交付'}</span><h3>${esc(t.stop.reason)}</h3><p>恢复条件：${esc(t.stop.condition)}。已保存的产物和历史记录保留。</p></div></section>` : ''}
      <div class="detail-grid">
        <section class="main-column">
          <section class="panel requirement"><div class="section-label"><span>${icon('scroll')}原始需求</span><span class="small">需求保持原文</span></div><p>${esc(t.requirement)}</p><div class="scope-row"><span>${icon('file')}范围：${esc(t.range)}</span><span>${icon('branch')}${esc(t.cwd)}</span></div></section>
          <section class="panel acceptance"><div class="panel-head"><div><h2>验收清单</h2><span class="small">调度方维护标准，执行方只提供证据</span></div><span class="mono small">${t.acceptance.filter(a => a.state === 'pass').length}/${t.acceptance.length} 已通过 · 模拟</span></div><div class="layout-acceptance">${NPCRecommended.acceptanceRows(t, t.rounds.at(-1), { esc, icon, button })}</div></section>
          <div class="detail-tabs" role="tablist" aria-label="任务详情栏目">${[['flow', '流程与节点'], ['report', '交付报告'], ['history', '办旨总账']].map(([key, name]) => `<button role="tab" aria-selected="${state.detailTab === key}" data-action="detail-tab" data-value="${key}" class="${state.detailTab === key ? 'active' : ''}">${name}</button>`).join('')}</div>
          ${state.detailTab === 'flow' ? flow(t) : state.detailTab === 'report' ? report(t) : `<section class="panel">${NPCLedger.render(t, state.data.audit, { esc, icon, button }, state.folds)}${NPCShared.auditFooter(t)}</section>`}
        </section>
        <aside class="side-column">
          <section class="panel budget"><span class="eyebrow">TASK GUARDRAILS</span><h2>预算与护栏</h2>${[['模型调用', t.budget.calls, t.budget.maxCalls, '次'], ['累计 Token', t.budget.tokens, t.budget.maxTokens, ''], ['执行步骤', t.budget.steps, t.budget.maxSteps, '步']].map(([label, value, max, unit]) => `<div class="budget-row"><span>${label}</span><strong class="mono">${esc(value.toLocaleString())} <small>/ ${esc(max.toLocaleString())} ${unit}</small></strong>${typeof value === 'number' && typeof max === 'number' && max > 0 ? `<div class="mini-progress"><i style="width:${Math.min(100, value / max * 100)}%"></i></div>` : ''}</div>`).join('')}<div class="breaker-count"><span>封驳断路器</span><span>${[1, 2, 3].map(i => `<i class="${i <= t.rejected ? 'filled' : ''}"></i>`).join('')}<strong class="mono">${t.rejected}/3</strong></span></div><p class="small">跨轮累计；达到上限停止。历史封驳在重置后仍保留。</p></section>
          <section class="panel team"><div class="section-label"><span>本单编成</span><span class="tier">${esc(t.tier)}</span></div>${[...new Set(t.rounds.at(-1).nodes.map(n => n.role))].map((role, i) => `<div class="team-person"><span class="avatar">${esc(role[0])}</span><span><strong>${esc(role)}</strong><small>${i === 0 ? '统一调度与验收' : role.includes('刑') || role.includes('门') ? '独立质量门' : '执行与产物'}</small></span></div>`).join('')}<a href="#roles" class="text-link">查看角色职责 ${icon('arrow')}</a></section>
          <section class="panel delivery-rule">${icon('shield')}<h3>完成有据，才算交付</h3><p class="small">实际产物可访问、独立质量门通过、验收逐项满足、最终报告已保存。</p><span class="small">节点变绿或产生 commit<br>不能单独证明交付。</span></section>
          <div class="secondary-actions">${!['delivered', 'canceled'].includes(t.status) ? button('cancel', '撤旨', '', 'ghost danger-text', `data-id="${t.id}"`) : ''}${button('export-task', '导出任务档案', 'download', 'ghost', `data-id="${t.id}"`)}</div>
        </aside>
      </div>`
  }
  function ensureDetail(t) {
    if (t?.summaryOnly && !t.detailLoading && !t.detailError && NPCAPI.detail) {
      queueMicrotask(() => { NPCAPI.detail(t.id).catch(() => {}) })
    }
  }
  function flow(t) {
    const latest = t.rounds.at(-1)
    const current = (t.stop && latest.nodes.find(n => n.id === t.stop.node)) || latest.nodes.find(n => ['running', 'blocked', 'rejected'].includes(n.state)) || latest.nodes.find(n => n.state === 'pending')
    const location = ['delivered', 'canceled'].includes(t.status) ? `${NPCStatus.get('task', t.status).label} · ${t.status === 'delivered' ? '本轮办结' : '不再流转'}` : current ? `${NPCStatus.node(t, latest, current).label}：${current.kind} · ${current.role}` : '本轮节点已办结，待收口'
    const legend = [...Object.values(NPCStatus.catalog.node), NPCStatus.get('task', 'stopped')].map(info => `<span class="status-label status-${info.tone}">${esc(info.label)}</span>`).join('')
    return `<section class="panel flow-panel"><div class="panel-head"><div><h2>办旨流程图</h2><span class="small">顺着箭头看流转，点击节点查阅输入与输出</span></div>${button('flow-expand', '展开全图', 'arrow', 'secondary', `data-id="${t.id}" data-round="${latest.n}"`)}</div><div class="flow-overview"><strong>${icon(NPCStatus.get('task', t.status).icon)}${esc(location)}</strong><div class="flow-legend" aria-label="流程图图例">${legend}</div></div>${t.rounds.slice().reverse().map(round => `<details class="flow-round" ${round === latest ? 'open' : ''}><summary><span class="round-tag">第 ${round.n} 轮${round === latest ? ' · 本轮' : ' · 留档'}</span><span class="small">${esc(round.goal)}</span>${icon('chevron')}</summary>${flowDiagram(t, round)}</details>`).join('')}<div class="panel-footnote">${icon('shield')}实线表示办理顺序，红色虚线表示封驳重做规则；示例图不代表真实宿主已执行。</div></section>`
  }
  function flowDiagram(t, round, surface = 'detail') {
    if (!round.nodes.length) return '<div class="inline-empty">尚无办旨节点，等待拆解诏令。</div>'
    // SVG 连线与 HTML 按钮共用坐标，节点仍沿用既有抽屉事件和键盘焦点。
    const cardWidth = 176, cardHeight = 112, width = 672
    const rows = Math.ceil(round.nodes.length / 3), height = 72 + (rows - 1) * 192 + cardHeight + 64
    const points = round.nodes.map((node, i) => {
      const row = Math.floor(i / 3)
      const col = row % 2 ? 2 - i % 3 : i % 3
      return { node, x: 32 + col * 216, y: 72 + row * 192, row }
    })
    const prefix = `flow-${t.id}-${round.n}-${surface}`
    const colors = { done: 'var(--success)', running: 'var(--primary)', pending: 'var(--faint)', rejection: 'var(--danger)' }
    const markers = Object.entries(colors).map(([name, color]) => `<marker id="${prefix}-${name}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 1 1 L 9 5 L 1 9" fill="none" stroke="${color}" stroke-width="1.5"/></marker>`).join('')
    const edges = points.slice(0, -1).map((p, i) => {
      const q = points[i + 1]
      let d
      if (p.row !== q.row) d = `M ${p.x + cardWidth / 2} ${p.y + cardHeight} V ${q.y - 6}`
      else {
        const forward = q.x > p.x
        d = `M ${forward ? p.x + cardWidth : p.x} ${p.y + cardHeight / 2} H ${forward ? q.x - 6 : q.x + cardWidth + 6}`
      }
      const status = p.node.state === 'done' ? q.node.state === 'running' ? 'running' : 'done' : 'pending'
      return `<path class="flow-edge ${status}" d="${d}" marker-end="url(#${prefix}-${status})"/>`
    }).join('')
    const build = points.find(p => p.node.kind === '施工')
    const reviews = points.filter(p => ['初审', '复审'].includes(p.node.kind))
    const reviewer = reviews.find(p => p.node.state === 'rejected') || reviews[0]
    let rework = '', reworkNote = ''
    if (build && reviewer) {
      const b = build, r = reviewer
      const recorded = round.nodes.some(n => n.state === 'rejected' || n.docs.some(d => d.type === '封驳') || n.events?.some(e => e.action.includes('封驳')))
      const cutoff = round === t.rounds.at(-1) && t.stop?.kind === 'breaker'
      const label = cutoff ? '封驳已达上限 · 本轮停办' : recorded ? round === t.rounds.at(-1) ? '已有封驳记录 · 重做须再审' : '本轮已封驳 · 新方案见最新轮次' : '若封驳 → 工部重做 → 再审'
      // 同行回路走上方，不同行回路走行间和左侧，避免线穿过节点。
      const d = r.row === b.row ? `M ${r.x + cardWidth / 2} ${r.y} V ${r.y - 32} H ${b.x + cardWidth / 2} V ${b.y - 6}` : `M ${r.x + cardWidth / 2} ${r.y + cardHeight} V ${r.y + cardHeight + 32} H 16 V ${b.y - 32} H ${b.x + cardWidth / 2} V ${b.y - 6}`
      rework = `<path class="flow-edge rework ${recorded ? 'recorded' : ''}" d="${d}" marker-end="url(#${prefix}-rejection)"/><text class="flow-rework-label" x="${width / 2}" y="24" text-anchor="middle">${esc(label)}</text>`
      reworkNote = `<div class="flow-rework-note">${icon(cutoff ? 'pause' : 'branch')}<span>${esc(label)}。${cutoff ? '需另拟方案后显式续办。' : '旧版意见保留，验收仍须针对最终版本。'}</span></div>`
    }
    const nodeDescriptions = { 立项: '承旨判级', 拆解: '拟定诏令', 施工: '按诏令施工', 初审: '独立核验', 复审: '独立封驳', 收口: '核对最终版本', 验收: '逐条核验条陈', 交付: '呈报成果', 承办: '直答回奏', 备环境: '准备前置条件', 前置评审: '核准施工方案', 部署: '授权范围内办理', 文档: '同步交旨说明', 审计: '归档经验与记录' }
    const cards = points.map(({ node: n, x, y }, i) => {
      const gate = ['初审', '复审', '前置评审', '验收'].includes(n.kind)
      const info = NPCStatus.node(t, round, n)
      const stopped = info.located
      const selected = state.drawer?.taskId === t.id && state.drawer.nodeId === n.id && state.drawer.roundNumber === round.n
      return `<button class="flow-card ${esc(n.state)}${stopped ? ' halted' : ''}${selected ? ' selected' : ''}" style="left:${x}px;top:${y}px" data-action="node" data-task="${t.id}" data-node="${n.id}" data-round="${round.n}" title="${esc(info.description)}" aria-label="第 ${round.n} 轮，${esc(n.kind)}，${esc(n.role)}，${esc(info.description)}，查看输入与输出"${t.status === 'running' && round === t.rounds.at(-1) && n.state === 'running' ? ' aria-current="step"' : ''}><span class="flow-card-top"><span class="mono">${String(i + 1).padStart(2, '0')}</span><span class="flow-card-type">${icon(stopped ? 'pause' : gate ? 'shield' : info.icon)}${gate ? '质量门' : '办理节点'}</span></span><span class="flow-card-title">${esc(n.kind)}<small>${esc(n.role)}</small></span><span class="flow-card-bottom">${statusText(info)}<span class="mono">${esc(n.version)}</span></span><span class="sr-only">${esc(nodeDescriptions[n.kind] || '按本轮诏令办理')}</span></button>`
    }).join('')
    return `<div class="flow-scroll" tabindex="0" role="region" aria-label="第 ${round.n} 轮流程图，可横向滚动并点击节点"><div class="flow-canvas" style="width:${width}px;height:${height}px"><svg class="flow-connections" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" aria-hidden="true"><defs>${markers}</defs>${edges}${rework}</svg>${cards}</div></div>${reworkNote}<p class="flow-help">依编号与箭头顺序阅读 · 点击任一节点查看输入、输出与流转记录</p>`
  }
  function report(t) {
    if (!t.delivery) return `<section class="panel"><div class="empty">${icon('file')}<h3>还没有最终交付报告</h3><p>${t.status === 'canceled' ? `${NPCStatus.get('task', 'canceled').label}，历史产物保留。` : t.stop ? `${NPCStatus.get('task', t.status).label}；必要条件未满足，不标记为交旨。` : '必要质量门和逐项验收完成后，报告自动生成。'}</p>${button('detail-tab', '查看办理流程', 'back', 'secondary', 'data-value="flow"')}</div></section>`
    const simulated = window.NPCUI?.context !== 'harness'
    const version = t.deliveryVersion || t.raw?.task?.delivery?.version
    const nodes = t.rounds.at(-1).nodes.filter(n => n.state === 'done' && (!version || n.version === version))
    const files = [...new Set(nodes.flatMap(n => n.artifacts || []).filter(a => a.type !== 'diff' && a.type !== 'answer').map(a => a.name))]
    const checks = nodes.filter(n => n.verification).map(n => `${n.verification.actor} · ${n.verification.version} · ${NPCStatus.get('verification', n.verification.result).label}`)
    const passed = t.acceptance.filter(a => a.state === 'pass').length
    return `<section class="panel report"><div class="report-top">${icon('shield')}<div><span class="eyebrow">DELIVERY RECORD</span><h2>交旨回奏</h2></div>${button('export-report', '下载回奏', 'download', 'secondary', `data-id="${esc(t.id)}"`)}</div><div class="report-status">${badge(t)}<span>验收条陈 ${passed}/${t.acceptance.length} 已通过${simulated ? ' · 模拟证据' : ''}${version ? ` · ${esc(version)}` : ''}</span></div><p data-original>${esc(t.delivery)}</p><div class="report-files"><div>${icon('file')}交付物<span class="mono">${t.tier === '直答' ? '承办回答' : esc(files.join(' · ') || '未记录文件成果')}</span></div><div>${icon('shield')}核验<span>${esc(checks.join('；') || (t.tier === '直答' ? '直答不要求文件验证' : '未记录本版核验'))}</span></div><div>${icon('branch')}提交<span>${t.tier === '直答' ? '不适用' : '未记录提交'}</span></div></div>${simulated ? '<div class="panel-footnote">本报告为模拟原型，不表示真实宿主执行成功。</div>' : ''}</section>`
  }
  function auditList(items, compact = false) {
    return `<div class="audit-list">${items.map(a => {
      const text = String(a.detail ?? '')
      const long = text.length > 320 || text.split('\n').length > 4
      const body = long ? `<details class="audit-original" data-fold="audit/${esc(a.id || `${a.task}/${a.at}/${a.action}`)}"><summary><span class="audit-preview" data-original>${esc(text.slice(0, 160))}…</span><span class="small">查阅原文 · ${text.length} 字</span>${icon('chevron')}</summary><pre class="document" data-original tabindex="0" aria-label="起居原文，可滚动">${esc(text)}</pre></details>` : `<p data-original>${esc(text)}</p>`
      const taskId = String(a.task || '旨意未记载')
      const taskLabel = taskId.length > 18 ? `${taskId.slice(0, 8)}…${taskId.slice(-4)}` : taskId
      const context = compact ? `<div class="audit-task-context"><span class="project-label" data-original title="${esc(a.projectName || '项目未记载')}">${icon('folder')}<span>${esc(a.projectName || '项目未记载')}</span></span>${a.taskAvailable ? button('task-detail', esc(taskLabel), '', 'ghost audit-task-link', `data-id="${esc(a.task)}" aria-label="查阅旨意 ${esc(taskId)}" title="查阅关联旨意 ${esc(taskId)}"`) : `<span class="mono small audit-task-id" aria-label="关联旨意 ${esc(taskId)}，未载入" title="关联旨意 ${esc(taskId)}，未载入">${esc(taskLabel)}</span>`}<span class="audit-task-summary small" data-original title="${esc(a.taskTitle || '旨意摘要未记载')}">${esc(a.taskTitle || '旨意摘要未记载')}</span></div>` : ''
      return `<div class="audit-item"><span class="audit-dot" aria-hidden="true"></span><span class="mono small">${esc(a.at)}</span><div>${compact ? `<div class="audit-record-heading"><strong>${esc(a.action)}</strong><small>${esc(a.actor)}</small></div>${context}${body}` : `<strong>${esc(a.action)}</strong>${body}<small>${esc(a.actor)} · ${esc(a.task)}</small>`}</div></div>`
    }).join('') || (compact ? '<div class="empty"><h3>暂无匹配记录</h3><p>可调整筛选；旨意受理与流转后会留下起居记录。</p></div>' : '<div class="empty"><h3>暂无关联审计</h3><p>任务受理与状态变更后会留下记录。</p></div>')}</div>`
  }
  function auditPage() {
    const f = state.auditFilter
    const tasks = new Map(state.data.tasks.map(t => [t.id, t]))
    const entries = state.data.audit.map(a => {
      const task = tasks.get(a.task)
      return { ...a, projectId: task?.projectId, projectName: task ? NPCShared.projectName(task, state.data.projects || []) : '',
        taskAvailable: Boolean(task), taskTitle: typeof task?.title === 'string' ? task.title.trim() : '' }
    })
    const rows = NPCCollection.auditFilter(entries, { ...f, projectId: state.project })
    const batch = NPCCollection.page(rows, { limit: state.auditLimit })
    const range = f.from || f.to ? `${f.from.replaceAll('-', '/') || '不限'} – ${f.to.replaceAll('-', '/') || '不限'}` : '全部时间'
    const expanded = $('audit-date-popup')?.matches(':popover-open') || false
    return `<div class="menu-page audit-page"><section class="page-intro reveal"><div><h1>起居注</h1><p class="small">记旨意流转，留每次变更；封存不抹去历史。</p></div></section>
      <div class="audit-search-toolbar" role="group" aria-label="检索与筛选起居记录"><div class="search-field">${icon('search')}<input type="search" id="audit-query" data-audit-filter="query" value="${esc(f.query)}" aria-label="检索起居记录" placeholder="检索旨意、项目、记事官或原文">${projectFilterButton()}</div><button type="button" class="button secondary audit-date-trigger${f.from || f.to ? ' active' : ''}" id="audit-date-trigger" data-action="audit-date-picker" aria-haspopup="dialog" aria-controls="audit-date-popup" aria-expanded="${expanded}" title="按 UTC 整日筛选"><span>${esc(range)}</span>${icon('calendar')}</button></div>
      <section class="panel audit-panel reveal"><div class="panel-head"><h2>起居记录</h2><div class="audit-panel-tools"><div class="audit-count"><span class="small" role="status">显示 ${batch.items.length} / ${batch.total} 条匹配记录</span>${NPCAPI.audit ? '<span class="small" title="当前只含已加载记录，不代表全部台账；可从旨意奏卷查阅历史。">仅含已载记录 · 奏卷可查历史</span>' : ''}</div>${button('export-audit', '', 'download', 'ghost audit-export', 'aria-label="导出起居注" title="导出起居注"')}</div></div><div class="menu-scroll" data-scroll="audit-list" tabindex="0" role="region" aria-label="起居记录，可滚动">${auditList(batch.items, true)}${batch.hasMore ? button('more-audit', '再看 100 条', 'plus', 'secondary') : ''}</div></section></div>`
  }
  let auditDateMonth = new Date()
  let auditDateStart = ''
  const utcDay = date => date.toISOString().slice(0, 10)
  function auditCalendar() {
    const from = auditDateStart || state.auditFilter.from
    const to = auditDateStart ? '' : state.auditFilter.to
    const today = utcDay(new Date())
    const month = offset => {
      const first = new Date(Date.UTC(auditDateMonth.getUTCFullYear(), auditDateMonth.getUTCMonth() + offset, 1))
      const monday = (first.getUTCDay() + 6) % 7
      const year = first.getUTCFullYear()
      const nav = step => `<button type="button" class="icon-button" data-action="audit-date-nav" data-value="${step}" aria-label="${({ '-12': '上一年', '-1': '上个月', '1': '下个月', '12': '下一年' })[step]}">${Math.abs(step) === 12 ? icon(step < 0 ? 'chevron-left' : 'chevron') : ''}${icon(step < 0 ? 'chevron-left' : 'chevron')}</button>`
      const title = `<select data-audit-month="${offset}" aria-label="${offset ? '右侧' : '左侧'}月份">${Array.from({ length: 12 }, (_, i) => `<option value="${i}"${i === first.getUTCMonth() ? ' selected' : ''}>${year}年 ${i + 1}月</option>`).join('')}</select>`
      const days = Array.from({ length: 42 }, (_, i) => {
        const date = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth(), i - monday + 1))
        const value = utcDay(date)
        if (date.getUTCMonth() !== first.getUTCMonth()) return `<span class="audit-day outside" aria-hidden="true">${date.getUTCDate()}</span>`
        const selected = value === from || value === to
        const within = from && to && value > from && value < to
        return `<button type="button" class="audit-day${selected ? ' selected' : within ? ' in-range' : ''}" data-action="audit-date-day" data-date="${value}" aria-label="${value}" aria-pressed="${selected}"${value === today ? ' aria-current="date"' : ''}>${date.getUTCDate()}</button>`
      }).join('')
      return `<section class="audit-calendar-month"><div class="audit-calendar-bar"><div class="audit-calendar-nav">${offset ? '' : nav(-12) + nav(-1)}</div>${title}<div class="audit-calendar-nav">${offset ? nav(1) + nav(12) : ''}</div></div><div class="audit-weekdays" aria-hidden="true">${['一', '二', '三', '四', '五', '六', '日'].map(day => `<span>${day}</span>`).join('')}</div><div class="audit-calendar-days">${days}</div></section>`
    }
    return `<span class="audit-date-status" role="status">${auditDateStart ? `已选 ${esc(auditDateStart)}，请选择结束日期` : '点选开始和结束日期，按 UTC 整日筛选。'}</span><div class="audit-calendar-months">${month(0)}${month(1)}</div><div class="audit-date-shortcuts">${[['today', '今天'], ['yesterday', '昨天'], ['3', '过去 3 天'], ['7', '过去 7 天'], ['all', '全部时间']].map(([value, label]) => `<button class="button ghost" data-action="audit-date-shortcut" data-value="${value}">${label}</button>`).join('')}</div>`
  }
  function openAuditDates(target) {
    let popup = $('audit-date-popup')
    if (popup?.matches(':popover-open')) { popup.hidePopover(); return }
    auditDateStart = ''
    auditDateMonth = new Date(state.auditFilter.from ? `${state.auditFilter.from}T00:00:00Z` : Date.now())
    if (!popup) {
      popup = document.createElement('div')
      popup.id = 'audit-date-popup'
      popup.className = 'audit-date-popover'
      popup.setAttribute('popover', 'auto')
      popup.setAttribute('role', 'dialog')
      popup.setAttribute('aria-label', '选择时间范围')
      document.body.append(popup)
      pickerLayoutObserver.observe(popup)
    }
    popup.innerHTML = auditCalendar()
    popup.showPopover({ source: target })
    positionPicker(popup, target, 560)
    popup.querySelector('[aria-current="date"],[aria-pressed="true"],.audit-day[data-date]')?.focus({ preventScroll: true })
  }
  function setAuditDates(from, to) {
    state.auditFilter.from = from
    state.auditFilter.to = to
    state.auditLimit = 100
    auditDateStart = ''
    $('audit-date-popup')?.hidePopover()
    render(['audit-list'])
    $('audit-date-trigger')?.focus({ preventScroll: true })
  }
  function chooseAuditDay(value) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return
    if (auditDateStart) {
      const range = [auditDateStart, value].sort()
      setAuditDates(range[0], range[1])
    } else {
      auditDateStart = value
      $('audit-date-popup').innerHTML = auditCalendar()
      $('audit-date-popup').querySelector(`[data-date="${value}"]`)?.focus({ preventScroll: true })
      schedulePickerPosition()
    }
  }
  function auditDateShortcut(value) {
    if (value === 'all') { setAuditDates('', ''); return }
    const end = new Date()
    if (value === 'yesterday') end.setUTCDate(end.getUTCDate() - 1)
    const start = new Date(end)
    if (value === '3' || value === '7') start.setUTCDate(start.getUTCDate() - Number(value) + 1)
    setAuditDates(utcDay(start), utcDay(end))
  }
  function roles() {
    const groups = ['all', '三省', '六部', '外协']
    const provinces = ['中书省', '门下省', '尚书省']
    const roster = state.data.roles || NPCMock.roles
    return `<div class="menu-page roles-page"><section class="page-intro reveal"><h1>各司其职，按需编成。</h1><p class="small">点开官员名册，配置模型、角色规程与办事偏好。${window.NPCUI ? '配置随当前来源会话保存。' : '独立原型仅保存模拟配置。'}</p></section><div class="toolbar role-toolbar"><div class="segmented" role="group" aria-label="按官署筛选">${groups.map(g => `<button type="button" data-action="role-filter" data-value="${g}" class="${g === state.roleFilter ? 'active' : ''}" aria-pressed="${g === state.roleFilter}">${g === 'all' ? '全部' : g}</button>`).join('')}</div></div><section class="roles-grid">${roster.filter(r => state.roleFilter === 'all' || (state.roleFilter === '三省' ? provinces.includes(r.org) : r.org === state.roleFilter)).map(r => {
      const id = r.id || r.name
      const count = state.data.tasks.filter(t => ['running', 'queued'].includes(t.status) && (t.rounds?.at(-1)?.nodes?.some(n => n.role === id) || t.role === id)).length
      const intake = !window.NPCUI || !NPCUI.buttonAttrs('new-role', `data-role="${id}"`)
      const model = r.model ? `<span class="role-model" title="${esc(`${r.model.provider} · ${r.model.model}`)}">${esc(r.model.model)}</span>` : ''
      return `<article class="role-card reveal"><button type="button" class="role-card-main" data-action="role-config" data-role="${esc(id)}" aria-label="配置${esc(r.name)}"><span class="role-card-head"><span class="role-avatar" aria-hidden="true">${esc(id[0])}</span><span class="role-title"><span class="role-name">${esc(r.name)}</span><span class="small">${esc(r.org)}</span></span><span class="tier">${esc(r.tag)}</span></span><span class="role-duty-row"><strong>${esc(r.duty)}</strong>${model}</span><span class="role-description">${esc(r.description)}</span></button><div class="role-card-footer"><span class="small" title="仅统计已加载的待办和办理中旨意">${count ? `在办关联 ${count} 道` : '暂无在办关联'}</span>${intake ? button('new-role', '委托', 'plus', 'ghost', `data-role="${esc(id)}"`) : ''}</div></article>`
    }).join('')}</section></div>`
  }
  let roleEditor = null
  let roleLoad = 0
  function configurationPanel(title, id, content, className) {
    return `<section class="drawer ${className}" role="dialog" aria-modal="true" aria-labelledby="${id}"><header class="drawer-heading"><div><h2 id="${id}">${title}</h2></div><button type="button" class="icon-button" data-action="close" aria-label="关闭${title}">${icon('x')}</button></header>${content}</section>`
  }
  function roleSheet(content) {
    return configurationPanel('官员配置', 'role-sheet-title', content, 'role-config-panel')
  }
  async function openRoleConfig(id) {
    const token = ++roleLoad
    roleEditor = null
    state.modal = 'role-config'
    openOverlay(roleSheet('<div class="drawer-body form-body" role="status">正在读取官员配置…</div>'), 'detail')
    try {
      const result = await NPCAPI.roleConfig(id)
      if (token !== roleLoad || state.modal !== 'role-config') return
      if (!result?.config || !result?.official || !Array.isArray(result.models)) throw new Error('官员配置未读全，请重试')
      roleEditor = result
      drawRoleForm()
    } catch (error) {
      if (token !== roleLoad || state.modal !== 'role-config') return
      openOverlay(roleSheet(`<div class="drawer-body form-body"><p class="form-error" role="alert">${esc(error.message)}</p>${button('role-config', '重试读取', '', 'secondary', `data-role="${esc(id)}"`)}</div>`), 'detail')
    }
  }
  function drawRoleForm() {
    const { config: r, official, models, sourceModel, warnings = [] } = roleEditor
    const routeKey = model => model ? JSON.stringify({ provider: model.provider, model: model.model || model.id }) : ''
    const selected = routeKey(r.model)
    const options = models.map(m => ({ value: routeKey(m), label: m.name || `${m.provider} · ${m.id}` }))
    if (r.model && !options.some(m => m.value === selected)) options.unshift({ value: selected, label: `${r.model.provider} · ${r.model.model}（当前配置）` })
    openOverlay(roleSheet(`<form id="role-config-form"><div class="drawer-body form-body"><div class="role-identity"><span class="role-avatar">${esc(official.id[0])}</span><div><h3>${esc(official.id)}</h3><p class="small">${esc(official.org)} · ${esc(official.tag)}</p></div><span class="badge muted" id="role-config-origin">${r.customized ? '自定配置' : '官方配置'}</span></div><div class="role-config-grid"><div class="role-model-field"><label for="role-model">承办模型</label><select id="role-model" name="model" aria-describedby="role-model-help"><option value="">官方默认 · 跟随来源会话${sourceModel ? `（${esc(sourceModel.provider)} · ${esc(sourceModel.model)}）` : ''}</option>${options.map(o => `<option value="${esc(o.value)}"${o.value === selected ? ' selected' : ''}>${esc(o.label)}</option>`).join('')}</select><p class="field-help" id="role-model-help">${warnings.length ? esc(warnings.join('；')) : models.length ? '选用宿主已配置的模型，下次派单生效。' : '宿主尚无模型目录，可先保留跟随来源会话。'}</p></div><div><label for="role-name">显示名称</label><input id="role-name" name="name" required value="${esc(r.name)}"></div><div><label for="role-duty">职掌</label><input id="role-duty" name="duty" required value="${esc(r.duty)}"></div><div class="role-wide"><label for="role-description">官员介绍</label><textarea id="role-description" name="description" rows="2" required>${esc(r.description)}</textarea></div><div class="role-wide"><label for="role-instructions">办事偏好</label><textarea id="role-instructions" name="instructions" rows="3" placeholder="例如：先列证据，再给结论；回奏保持简明。">${esc(r.instructions)}</textarea><p class="field-help">官方默认沿用各节点诏令。自定偏好不改变官员身份、授权范围与独立验收。</p></div></div><p class="small">${window.NPCUI ? '保存于当前来源会话；已派出的办差沿用原配置。' : '此处仅为模拟配置，不调用真实模型。'}${official.tag === '待实现' ? '该官独立执行仍待实现。' : ''}</p><div id="form-error" class="form-error" role="alert"></div></div><footer class="drawer-footer"><button type="button" class="button ghost" data-action="role-default">恢复官方配置</button><span class="role-footer-spacer"></span><button type="submit" class="button primary">${icon('check')}保存配置</button></footer></form>`), 'detail')
    $('role-instructions').parentElement.insertAdjacentHTML('beforebegin', `
      <div class="role-wide"><label for="role-prompt">角色提示词 · 完整办事规程</label>
      <textarea id="role-prompt" class="role-prompt" name="prompt" rows="16" required aria-describedby="role-prompt-help"></textarea>
      <p class="field-help" id="role-prompt-help">已载入完整角色规程，可直接调整并保存。规程与办事偏好共同生效；本次诏令、授权和独立验收仍由朝廷制度裁决。</p></div>`)
    $('role-prompt').value = r.prompt ?? official.prompt ?? ''
    prepareFields($('role-config-form'))
  }
  function settings() {
    if (window.NPCUI) return NPCUI.settings(esc, icon)
    const s = state.data.settings
    return `<form id="settings-form" class="settings-page"><div class="settings-scroll">
      <section class="panel" data-settings-section="workspace" data-settings-label="工作目录" data-settings-icon="folder"><div class="panel-head"><div><h2>工作目录与隔离</h2><span class="small">修改任务始终绑定已确定的目录</span></div></div><div class="form-body"><p class="field-help">此处设置仅影响原型模拟。</p><label for="settings-cwd">默认工作目录</label><input id="settings-cwd" name="cwd" required value="${esc(s.cwd)}"><p class="field-help">不静默回落到插件源码目录。任务范围与既有改动必须可区分。</p><label for="isolation">工作区策略</label><select id="isolation" name="isolation"><option value="isolated" ${s.isolation === 'isolated' ? 'selected' : ''}>独立任务工作区（目标设计）</option><option value="serial" ${s.isolation === 'serial' ? 'selected' : ''}>同目录串行，冲突时停机</option></select></div></section>
      <section class="panel" data-settings-section="execution" data-settings-label="执行与授权" data-settings-icon="shield"><div class="panel-head"><h2>执行与授权</h2><span class="badge ${s.agents && s.model ? 'success' : 'danger'}">${s.agents && s.model ? '模拟环境可用' : '模拟能力缺失'}</span></div><div class="form-body"><h3>宿主能力模拟</h3><label class="setting-toggle"><span><strong>子会话执行能力</strong><small>关闭后，修改任务停机；直答不受影响</small></span><input type="checkbox" name="agents" ${s.agents ? 'checked' : ''}></label><label class="setting-toggle"><span><strong>模型与独立评审</strong><small>缺少模型时不能用模拟结果完成真实任务</small></span><input type="checkbox" name="model" ${s.model ? 'checked' : ''}></label><div class="form-divider"></div><h3>提交授权</h3><label class="setting-toggle"><span><strong>允许任务范围内本地提交</strong><small>默认关闭；不会真实执行 Git 操作</small></span><input type="checkbox" name="autoCommit" ${s.autoCommit ? 'checked' : ''}></label><p class="field-help">本地提交授权不包含推送、发布、删除分支或生产部署。</p><div class="form-divider"></div><h3>能力与授权分别判断</h3><p>宿主能力可用，不代表获得外部操作权限。已明确授权的常规步骤不重复确认。</p></div></section>
      <section class="panel" data-settings-section="appearance" data-settings-label="界面与数据" data-settings-icon="sun"><div class="panel-head"><h2>界面与数据</h2></div><div class="form-body">${NPCVariants.appearance()}<p class="small">外观切换即生效。原型状态保存于当前浏览器；文件模式下持久化能力因浏览器而异，失败时显示提示。</p></div></section>
      </div><footer class="settings-save"><div id="settings-error" class="form-error" role="alert"></div><button class="button primary" type="submit">${icon('check')}保存原型设置</button></footer></form>`
  }
  function settingsSources() {
    const template = document.createElement('template')
    template.innerHTML = NPCMorning.sourceSettings()
    const section = template.content.firstElementChild
    section.dataset.settingsSection = 'sources'
    section.dataset.settingsLabel = '朝报源'
    section.dataset.settingsIcon = 'file'
    return section
  }
  function selectSettingsSection(key, focus = false) {
    const panel = $('overlay-root').querySelector('.settings-detail-panel')
    if (!panel) return
    const sections = [...panel.querySelectorAll('[data-settings-section]')]
    if (!sections.some(section => section.dataset.settingsSection === key)) return
    const body = panel.querySelector('.settings-scroll')
    if (body.dataset.settingsActive !== key) {
      if (body.dataset.settingsActive) settingsScroll.set(body.dataset.settingsActive, body.scrollTop)
      sections.forEach(section => { section.hidden = section.dataset.settingsSection !== key })
      body.dataset.settingsActive = key
      body.scrollTop = settingsScroll.get(key) || 0
    }
    panel.querySelectorAll('[data-action="settings-tab"]').forEach(tab => {
      const selected = tab.dataset.value === key
      tab.setAttribute('aria-selected', String(selected))
      tab.tabIndex = selected ? 0 : -1
      if (selected && focus) tab.focus({ preventScroll: true })
    })
  }
  function openSettings() {
    if (state.busy || $('overlay-root').querySelector('.settings-detail-panel')) return
    state.modal = 'settings'
    window.NPCUI?.beginSettings?.()
    window.NPCVariants?.beginSettings?.()
    openOverlay(configurationPanel('朝廷设置', 'settings-dialog-title', settings(), 'settings-detail-panel'), 'detail')
    const panel = $('overlay-root').querySelector('.settings-detail-panel')
    const content = panel.querySelector('.settings-page')
    const body = content.querySelector('.settings-scroll')
    body.classList.add('drawer-body')
    body.append(settingsSources())
    body.insertAdjacentHTML('beforeend', `<section class="panel notes" data-settings-section="terminology" data-settings-label="用语说明" data-settings-icon="scroll">${NPCShared.terminology('用语与办理说明')}</section>`)
    if (window.NPCUI) {
      const info = document.createElement('section')
      info.dataset.settingsSection = 'info'
      info.dataset.settingsLabel = '运行说明'
      info.dataset.settingsIcon = 'shield'
      for (const section of body.querySelectorAll('[data-settings-section]')) {
        if (['appearance', 'sources'].includes(section.dataset.settingsSection)) continue
        const label = section.dataset.settingsLabel
        section.dataset.settingsInfo = section.dataset.settingsSection
        delete section.dataset.settingsSection
        const disclosure = document.createElement('details')
        disclosure.className = 'settings-info'
        disclosure.innerHTML = `<summary>${esc(label)}${icon('chevron')}</summary>`
        disclosure.append(section)
        info.append(disclosure)
      }
      body.append(info)
    }
    const sections = [...body.querySelectorAll('[data-settings-section]')]
    sections.forEach(section => {
      const key = section.dataset.settingsSection
      section.id ||= `settings-content-${key}`
      section.setAttribute('role', 'tabpanel')
      section.setAttribute('aria-labelledby', `settings-tab-${key}`)
      section.tabIndex = 0
    })
    const layout = document.createElement('div')
    layout.className = 'node-detail-layout settings-detail-layout'
    layout.innerHTML = `<nav class="node-detail-tabs settings-tabs" role="tablist" aria-label="朝廷设置栏目" aria-orientation="vertical">${sections.map(section => `<button type="button" id="settings-tab-${section.dataset.settingsSection}" role="tab" aria-selected="false" aria-controls="${section.id}" tabindex="-1" data-action="settings-tab" data-value="${section.dataset.settingsSection}">${icon(section.dataset.settingsIcon)}<span>${esc(section.dataset.settingsLabel)}</span></button>`).join('')}</nav>`
    body.before(layout)
    layout.append(body)
    settingsScroll.clear()
    selectSettingsSection('appearance')
    syncTabDirection()
    const footer = content.querySelector('.settings-save')
    if (footer) {
      footer.classList.add('drawer-footer')
    } else {
      content.insertAdjacentHTML('beforeend', '<footer class="drawer-footer"><span id="settings-error" class="form-error" role="alert"></span><button type="button" class="button primary" data-action="save-settings">保存</button></footer>')
    }
    document.querySelector('.settings-trigger')?.setAttribute('aria-expanded', 'true')
    courtWording(panel)
  }
  function syncTabDirection() {
    $('overlay-root').querySelectorAll('.node-detail-tabs').forEach(list => {
      list.setAttribute('aria-orientation', matchMedia('(max-width:650px)').matches ? 'horizontal' : 'vertical')
      list.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    })
  }
  window.addEventListener('resize', syncTabDirection)
  function openOverlay(html, layout = 'center') {
    overlayEpoch++
    const epoch = overlayEpoch
    document.dispatchEvent(new CustomEvent('npc-overlay-change'))
    if (!$('overlay-root').children.length) returnFocus = document.activeElement
    // 只保存内层奏卷，遮罩和外层始终复用；返回时恢复阅读位置。
    if ($('overlay-root').querySelector('.task-detail-panel')) {
      taskDetailReturn = { panel: $('overlay-root').querySelector('.task-detail-panel'), layout: 'detail', focus: document.activeElement, scroll: $('overlay-root').querySelector('.task-detail-panel .drawer-body').scrollTop, tab: taskDetailTab }
      taskDetailReturn.panel.remove()
    }
    const root = $('overlay-root')
    let overlay = root.firstElementChild
    const reused = Boolean(overlay)
    if (!overlay) {
      root.innerHTML = '<div class="overlay" data-close-overlay><div class="overlay-shade"></div></div>'
      overlay = root.firstElementChild
    }
    overlay.className = `overlay${layout === 'detail' ? ' overlay-detail' : layout === 'sheet' ? ' overlay-sheet' : ''}`
    for (const child of [...overlay.children]) if (!child.classList.contains('overlay-shade')) child.remove()
    overlay.insertAdjacentHTML('beforeend', html)
    if (reused) overlay.lastElementChild.style.animation = 'none'
    courtWording($('overlay-root'))
    const panel = $('overlay-root').querySelector('.task-detail-panel')
    if (panel) {
      const body = panel.querySelector('.drawer-body')
      decorateProjects(body, taskById(panel.dataset.task))
      body.dataset.disclosureScope = `task/${panel.dataset.task}/${taskDetailTab}`
      restoreDisclosures(body, body.dataset.disclosureScope)
    }
    syncTabDirection()
    document.body.classList.add('overlay-open')
    document.querySelector('.app').inert = true
    prepareFields($('overlay-root'))
    requestAnimationFrame(() => {
      if (epoch === overlayEpoch) $('overlay-root').querySelector('input:not([disabled]),select,textarea,button')?.focus()
    })
  }
  function closeOverlay(all = false) {
    if (state.busy) return
    if ($('overlay-root').querySelector('.settings-detail-panel')) {
      window.NPCUI?.cancelSettings?.()
      window.NPCVariants?.cancelSettings?.()
    }
    overlayEpoch++
    document.querySelector('.settings-trigger')?.setAttribute('aria-expanded', 'false')
    if (taskDetailReturn && !all) {
      const overlay = $('overlay-root').firstElementChild
      for (const child of [...overlay.children]) if (!child.classList.contains('overlay-shade')) child.remove()
      overlay.className = 'overlay overlay-detail'
      taskDetailReturn.panel.style.animation = 'none'
      overlay.append(taskDetailReturn.panel)
      syncTabDirection()
      state.modal = 'task-detail'; state.drawer = null
      const focus = taskDetailReturn.focus
      taskDetailTab = taskDetailReturn.tab
      taskDetailScroll.set(taskDetailTab, taskDetailReturn.scroll)
      $('overlay-root').querySelector('.task-detail-panel .drawer-body').scrollTop = taskDetailReturn.scroll
      taskDetailReturn = null
      focus?.focus({ preventScroll: true })
      render()
      return
    }
    const body = $('overlay-root').querySelector('.drawer-body')
    if (body) rememberDisclosures(body, body.dataset.disclosureScope || '')
    taskDetailReturn = null
    $('overlay-root').innerHTML = ''; document.body.classList.remove('overlay-open'); state.modal = null; state.drawer = null
    document.dispatchEvent(new CustomEvent('npc-overlay-change'))
    document.querySelector('.app').inert = false
    if (returnFocus?.isConnected) returnFocus.focus()
    else $('view').focus()
  }
  // 朝议各层只替换 drawer，沿用任务详情外壳、背景隔离与关闭处理。
  window.NPCOverlay = {
    open: html => openOverlay(html, 'detail'),
    panel: () => $('overlay-root').querySelector('.court-drawer'),
    replace(content) {
      const panel = this.panel()
      if (!panel) return
      if (typeof content === 'string') {
        const template = document.createElement('template')
        template.innerHTML = content
        content = template.content.firstElementChild
      }
      panel.replaceWith(content)
      content.style.animation = 'none'
      prepareFields(content)
      content.querySelector('button')?.focus({ preventScroll: true })
    },
    close: () => closeOverlay(true),
  }
  function detailNavigation(kind) {
    const label = kind === 'task' ? '旨意' : '办旨进程'
    const unit = kind === 'task' ? '旨' : '程'
    return `<div class="detail-navigation" role="group" aria-label="切换${label}"><button type="button" class="button secondary" data-action="${kind}-previous" aria-label="上一${unit}">${icon('chevron-left')}上一${unit}</button><button type="button" class="button secondary" data-action="${kind}-next" aria-label="下一${unit}">下一${unit}${icon('chevron')}</button></div>`
  }
  function syncDetailNavigation(panel, kind, rows, currentId) {
    const index = rows.findIndex(row => row.id === currentId)
    for (const [direction, offset] of [['previous', -1], ['next', 1]]) {
      const control = panel.querySelector(`[data-action="${kind}-${direction}"]`)
      const adjacent = index >= 0 ? rows[index + offset] : null
      control.disabled = !adjacent
      const unit = kind === 'task' ? '旨' : '程'
      control.title = adjacent ? `${direction === 'previous' ? '上一' : '下一'}${unit}：${adjacent.title || adjacent.kind}` : index < 0 ? kind === 'task' ? '本旨不在当前诏令簿中' : '本程不在当前办旨进程中' : `已至${direction === 'previous' ? '首' : '末'}${unit}`
    }
    const active = document.activeElement
    if (panel.contains(active) && active.disabled && active.closest('.detail-navigation')) {
      const fallback = panel.querySelector('.detail-navigation button:not([disabled])') || panel.querySelector('.drawer-heading [data-action="close"]')
      fallback?.focus({ preventScroll: true })
    }
  }
  function taskDetail(taskId, refresh = false) {
    const t = taskById(taskId)
    if (!t) { if (refresh) closeOverlay(true); toast('任务不存在，已返回看板'); return }
    if (!window.NPCRecommended) { location.hash = `task/${taskId}`; return }
    ensureDetail(t)
    if (!refresh) { taskDetailTab = 'overview'; taskDetailScroll.clear() }
    if (refresh) $('overlay-root').querySelectorAll('.task-detail-panel details[data-fold]').forEach(el => { state.folds[el.dataset.fold] = el.open })
    state.modal = 'task-detail'
    const content = NPCRecommended.dossier(t, { data: state.data, folds: state.folds, taskDetailTab }, { icon, esc, button, badge, flow, report, auditList }, true, true)
    if (refresh) {
      const panel = $('overlay-root').querySelector('.task-detail-panel')
      panel.dataset.task = t.id
      panel.querySelector('#task-detail-title').textContent = t.title
      syncDetailNavigation(panel, 'task', taskNavigationRows().slice(0, state.taskLimit), t.id)
      const focus = NPCFocus.capture(panel)
      const focusTab = document.activeElement?.dataset.action === 'task-detail-tab'
      const body = panel.querySelector('.drawer-body')
      rememberDisclosures(body, body.dataset.disclosureScope || '')
      body.innerHTML = content
      decorateProjects(body, t)
      body.dataset.disclosureScope = `task/${t.id}/${taskDetailTab}`
      restoreDisclosures(body, body.dataset.disclosureScope)
      body.setAttribute('aria-labelledby', `task-tab-${taskDetailTab}`)
      panel.querySelectorAll('[role="tab"]').forEach(tab => {
        const selected = tab.dataset.value === taskDetailTab
        tab.setAttribute('aria-selected', String(selected))
        tab.tabIndex = selected ? 0 : -1
      })
      courtWording(panel)
      body.scrollTop = taskDetailScroll.get(taskDetailTab) || 0
      if (focusTab) panel.querySelector('[aria-selected="true"]').focus({ preventScroll: true })
      panel.querySelector('.drawer-footer-actions').innerHTML = NPCRecommended.dossierActions(t, { button, esc })
      courtWording(panel.querySelector('.drawer-footer-actions'))
      if (!focusTab) NPCFocus.restore(focus, panel, body)
      return
    }
    const tabs = [['overview', '办理概况', 'scroll'], ['evidence', '成果核验', 'file'], ['flow', '办旨进程', 'branch'], ['history', '办旨总账', 'clock']]
    openOverlay(`<section class="drawer task-detail-panel" data-task="${esc(t.id)}" role="dialog" aria-modal="true" aria-labelledby="task-detail-title"><header class="drawer-heading"><div><h2 id="task-detail-title">${esc(t.title)}</h2></div><button class="icon-button" data-action="close" aria-label="关闭旨意详情">${icon('x')}</button></header><div class="node-detail-layout task-detail-layout"><nav class="node-detail-tabs task-detail-tabs" role="tablist" aria-label="旨意详情栏目" aria-orientation="vertical">${tabs.map(([key, name, glyph]) => `<button id="task-tab-${key}" role="tab" aria-selected="${key === taskDetailTab}" aria-controls="task-detail-content" tabindex="${key === taskDetailTab ? 0 : -1}" data-action="task-detail-tab" data-value="${key}">${icon(glyph)}<span>${name}</span></button>`).join('')}</nav><div id="task-detail-content" class="drawer-body" role="tabpanel" aria-labelledby="task-tab-${taskDetailTab}" tabindex="0">${content}</div></div><footer class="drawer-footer task-detail-footer">${detailNavigation('task')}<span class="drawer-footer-note">${icon('shield')}成果与核验仅用于原型演示</span><div class="drawer-footer-actions">${NPCRecommended.dossierActions(t, { button, esc })}</div></footer></section>`, 'detail')
    syncDetailNavigation($('overlay-root').querySelector('.task-detail-panel'), 'task', taskNavigationRows().slice(0, state.taskLimit), t.id)
  }
  let knowledgeView = null
  async function openKnowledge(id) {
    const epoch = overlayEpoch
    const route = location.hash
    const source = state.data.courtContext?.sessionId
    const task = await NPCAPI.detail(id)
    if (epoch !== overlayEpoch || route !== location.hash || source !== state.data.courtContext?.sessionId) return
    knowledgeView = { task, items: [], nextCursor: null }
    state.modal = 'knowledge'
    openOverlay(modal('经验簿', '本旨候选、独立专审与适用经验。', '<div class="knowledge-content"><p role="status">正在查阅经验候选…</p></div>'))
    const content = $('overlay-root').querySelector('.knowledge-content')
    try {
      const result = await NPCAPI.knowledge(id, 'list')
      if (!content.isConnected) return
      Object.assign(knowledgeView, result)
      content.innerHTML = NPCUI.knowledgeForm(task, knowledgeView, esc)
    } catch (error) {
      if (content.isConnected) content.innerHTML = `${NPCUI.knowledgeForm(task, knowledgeView, esc)}<p class="form-error" role="alert">${esc(error.message)}</p>`
    }
  }
  async function knowledgeCommand(kind, candidate) {
    const content = $('overlay-root').querySelector('.knowledge-content')
    if (!content || state.busy || !knowledgeView) return
    const view = knowledgeView
    const controls = [...content.querySelectorAll('button,input,textarea,select')]
    const disabled = controls.map(control => control.disabled)
    const draft = content.querySelector('#knowledge-form')
    const fields = draft ? [...new FormData(draft).entries()] : []
    const expanded = draft?.parentElement.open
    const focus = NPCFocus.capture(content)
    state.busy = true
    controls.forEach(control => { control.disabled = true })
    content.setAttribute('aria-busy', 'true')
    content.querySelector('#knowledge-error').textContent = ''
    content.querySelector('#knowledge-status').textContent = kind === 'review' ? '太史正在独立专审…' : '正在查阅…'
    try {
      const result = await NPCAPI.knowledge(view.task.id, kind === 'more' ? 'list' : kind,
        kind === 'more' ? { cursor: view.nextCursor } : {}, candidate)
      if (!content.isConnected) return
      if (kind === 'search') view.search = result
      else if (['list', 'more'].includes(kind)) {
        view.items = kind === 'more' ? [...new Map([...view.items, ...result.items].map(c => [c.id, c])).values()] : result.items
        view.nextCursor = result.nextCursor
      } else view.items = view.items.map(c => c.id === result.id ? { ...result, canApprove: c.canApprove } : c)
      content.innerHTML = NPCUI.knowledgeForm(view.task, view, esc)
      const restored = content.querySelector('#knowledge-form')
      if (restored) {
        restored.parentElement.open = expanded
        fields.forEach(([key, value]) => { if (restored.elements.namedItem(key)) restored.elements.namedItem(key).value = value })
      }
      NPCFocus.restore(focus, content, content.querySelector('button'))
      content.querySelector('#knowledge-status').textContent = '已据持久记录重查。'
    } catch (error) {
      if (content.isConnected) content.querySelector('#knowledge-error').textContent = error.message
    } finally {
      state.busy = false
      controls.forEach((control, i) => { control.disabled = disabled[i] })
      content.removeAttribute('aria-busy')
    }
  }
  function modal(title, subtitle, content, footer = '') {
    return `<section class="modal${state.modal === 'new' ? ' intake-modal' : ''}" role="dialog" aria-modal="true" aria-labelledby="modal-title"><div class="modal-heading"><div><h2 id="modal-title">${title}</h2><p>${subtitle}</p></div><button class="icon-button" data-action="close" aria-label="关闭">${icon('x')}</button></div>${content}${footer}</section>`
  }
  function newTask(role = '中书令', draft = '') {
    if (intakeReceipt) { showIntakeReceipt(); return }
    state.modal = 'new'
    if (window.NPCUI) { openOverlay(modal('下旨', '选定项目，写下目标，即可颁旨。', NPCUI.newForm(role, draft, esc, icon))); return }
    openOverlay(modal('下旨', '写下目标，演示自动办理至交旨或明确停办。', `<form id="new-form"><div class="form-body intake-body">
      <div class="intake-field"><label for="new-cwd">工作目录 <span class="small">· 模拟</span></label><input id="new-cwd" name="cwd" value="${esc(state.data.settings.cwd)}"><p class="field-help">纯问答无需目录；此处不修改真实工作区。</p></div>
      <div class="intake-field intake-requirement"><div class="intake-label-line"><label for="requirement">旨意 <span class="required">*</span></label><span id="requirement-count" class="field-help">${draft.length} 字</span></div><textarea id="requirement" name="requirement" rows="5" placeholder="写下要办的事，以及怎样算办妥。&#10;例如：补齐 CSV 导出，核验逗号、换行与空值。" required>${esc(draft)}</textarea></div>
      <div class="intake-options"><div class="intake-field"><label for="entry-role">承旨官</label><select id="entry-role" name="role">${NPCMock.roles.map(r => `<option ${r.name === role ? 'selected' : ''}>${r.name}</option>`).join('')}</select></div><div class="intake-field"><label for="intake-grade">旨意品级</label><select id="intake-grade" name="requestedGrade"><option value="">自动判级</option>${['S0', 'S1', 'M', 'L', 'XL'].map(g => `<option value="${g}">${g}</option>`).join('')}</select></div></div>
      <details class="intake-rules intake-demo"><summary>演示设置</summary><label for="demo-scenario">演示路径</label><select id="demo-scenario" name="scenario"><option value="success">自动办理至交旨</option><option value="reject">封驳后自动重做</option><option value="missing">缺少能力，明确停办</option><option value="straight">纯问答直接承办</option></select><div class="submit-mode"><label><input type="radio" name="mode" value="auto" checked> 自动办理</label><label><input type="radio" name="mode" value="draft"> 保存为${esc(NPCStatus.get('task', 'queued').label)}</label></div></details>
      <div id="form-error" class="form-error" role="alert"></div>
      </div><div class="modal-footer"><span class="intake-footer-note">${icon('shield')}仅模拟，不调用模型或修改文件</span><button type="submit" class="button primary">${icon('plus')}颁旨开办</button></div></form>`))
  }
  function showIntakeReceipt() {
    state.modal = 'intake-receipt'
    openOverlay(modal('旨意已受理', '保留回执，查账后继续查阅。', `<div class="form-body" data-intake-receipt role="status"><p>旨意号：<strong class="mono">${esc(intakeReceipt.id)}</strong></p><p>${esc(intakeReceipt.warning)}</p><p>已颁旨，请查阅宿主会话回执；重试查账只读取台账。</p></div><div class="modal-footer">${button('check-receipt', '重试查账', 'search', 'primary')}</div>`))
  }
  function openAcceptedTask(t) {
    intakeReceipt = null
    state.busy = false
    closeOverlay()
    location.hash = `task/${t.id}`
    state.taskId = t.id; state.route = 'tasks'; state.detailTab = 'flow'
    render()
    toast(`${t.id} 已受理，${NPCStatus.get('task', t.status).label}${t.status === 'running' ? ' · 自动办理' : t.status === 'stopped' ? ' · 能力缺失' : ''}`)
    if (t.status === 'running') NPCAPI.run(t.id, render)
  }
  function resumeModal(t) {
    state.modal = 'resume'
    if (window.NPCUI) { openOverlay(modal('续办', '继续未完成环节。', NPCUI.resumeForm(t, esc))); return }
    openOverlay(modal('恢复办理', '沿用原始需求与已保存证据，继续未完成环节。', `<form id="resume-form" data-id="${t.id}"><div class="form-body"><div class="resume-condition"><span class="mono small">${t.id}</span><h3>${esc(t.stop?.reason || `${NPCStatus.get('task', 'queued').label}，尚未开始`)}</h3><p>${esc(t.stop?.condition || '确认工作目录、所需能力及前置依赖可用')}</p></div>${t.stop?.kind === 'breaker' ? '<label for="new-plan">新的方案或分工 *</label><textarea id="new-plan" name="reason" rows="3" required placeholder="记录与原方案的差异，例如采用流式分批处理并调整承接方"></textarea>' : ''}<label class="checkbox-line"><input type="checkbox" name="confirmed" required> 我已确认上述前置条件（原型模拟）</label><p class="field-help">状态不明时先对账；不因句柄丢失重复派发。断路器重置保留历史封驳。</p><div id="form-error" class="form-error" role="alert"></div></div><div class="modal-footer"><button class="button primary" type="submit">${icon('play')}恢复自动办理</button></div></form>`))
  }
  function nodeDetailArchive(t, round, currentNode, selected) {
    const node = NPCShared.nodeArchive(currentNode, selected)
    const context = node.input || NPCMock.contextFor(t, round, node, 'current')
    const nodeStatus = selected ? NPCStatus.get('node', node.state) : NPCStatus.node(t, round, node)
    const rawDocs = docs => docs.map(d => `<article class="document"><div><span class="doc-tag ${d.type === '封驳' ? 'rejection' : ''}">${esc(d.type)}</span><strong>${esc(d.from)}</strong></div><pre>${esc(d.text)}</pre></article>`).join('')
    const frozenInput = context.source === 'dispatch' && (context.plan || context.usage)
      ? `<section class="drawer-section" data-frozen-input><h3>派发时计划与预算</h3><p class="small">按当时保存的条陈查阅，可展开完整原文。</p><details class="artifact" data-fold="dispatch-plan"><summary>${icon('scroll')}计划、验收版本与预算原文</summary><pre>${esc(JSON.stringify({
        grade: context.grade, required: context.required, criteriaVersion: context.criteriaVersion,
        budget: context.budget, usage: context.usage, plan: context.plan, roundPlan: context.roundPlan,
      }, null, 2))}</pre></details><details class="artifact" data-fold="dispatch-negative"><summary>${icon('archive')}方案与负证据原文</summary><pre>${esc(JSON.stringify({
        proposals: context.proposals ?? [], negative: context.negative ?? [],
      }, null, 2))}</pre></details></section>` : ''
    const input = `<div class="drawer-section"><div class="context-caption">${icon('scroll')}<div><strong>${context.source === 'dispatch' ? '派发时输入快照' : context.source === 'seed' ? '模拟派发上下文' : '当前诏令簿上下文'}</strong><p class="small">${context.source === 'dispatch' ? `保存于 ${esc(context.at)}；后续条陈变化不覆盖此快照。` : context.source === 'seed' ? '预置演示数据，不是实际派发证据。' : node.state === 'pending' ? '尚未派发；以下为当前待奉行上下文。' : '此节点未保存派发快照；当前内容不能作为历史输入证据。'}</p></div></div><h3>旨意原文</h3><article class="document"><pre>${esc(context.requirement)}</pre></article><h3>本轮目标与范围</h3><article class="document"><pre>${esc(context.goal)}</pre></article><dl class="node-facts"><dt>工作目录</dt><dd>${esc(context.cwd)}</dd><dt>准许范围</dt><dd>${esc(context.range)}</dd><dt>承旨官</dt><dd>${esc(node.role)}</dd><dt>轮次 / 版本</dt><dd>第 ${round.n} 轮 / ${esc(node.version)}</dd></dl><h3>验收条陈 · 输入时状态</h3>${context.acceptance.map(a => `<div class="context-item"><span class="mono">${esc(a.id)}</span><span>${esc(a.text)}</span><span class="small">${statusText(acceptanceStatus(a))} · 模拟</span></div>`).join('')}<h3>派发诏令</h3>${rawDocs(context.orders) || '<div class="inline-empty">尚无派发诏令正文。</div>'}<h3>前置节点输出</h3>${context.dependencies.map(n => `<article class="document"><div><strong>${esc(n.kind)}</strong><span class="mono small">${esc(n.id)} · ${esc(n.version)}</span></div><pre>${esc(n.result)}</pre>${n.artifacts.map(a => `<details class="artifact"><summary>${icon('file')}${esc(a.name)}</summary><pre>${esc(a.content)}</pre></details>`).join('')}</article>`).join('') || '<div class="inline-empty">无已办结的前置节点输出。</div>'}<h3>封驳与停办缘由</h3>${rawDocs(context.rejections)}${context.stop ? `<article class="document"><pre>${esc(context.stop.reason)}\n续办条件：${esc(context.stop.condition)}</pre></article>` : ''}${!context.rejections.length && !context.stop ? '<div class="inline-empty">本次输入无封驳或停办意见。</div>' : ''}</div>`
    const hasOutput = node.state === 'done' || node.state === 'rejected' || !!node.output
    const evidence = `<div class="drawer-section"><div class="evidence-version"><span class="badge ${nodeStatus.tone}" title="${esc(nodeStatus.description)}">${icon(nodeStatus.icon)}${esc(nodeStatus.label)}${nodeStatus.located ? ' · 停办位置' : ''} · ${hasOutput ? '示例输出已记录' : '尚无本次输出'}</span><span class="mono">${esc(node.version)}</span></div><p class="small">结论绑定此版本；改动后旧通过结论不再覆盖新产物。</p><h3>办差回奏 · 输出</h3>${hasOutput ? `<article class="document"><pre>${esc(node.output || node.docs.find(d => d.type === '回奏')?.text || '尚未保存回奏正文。')}</pre></article>` : '<div class="inline-empty">本次尚未办结，没有完成回奏与成果。停办缘由见流转记录。</div>'}<h3>产物与改动正文</h3>${(node.state === 'done' ? node.artifacts : []).map(a => `<details class="artifact" open><summary>${icon('file')}${esc(a.name)}<span class="mono">${esc(a.summary)}</span></summary><pre class="diff">${a.content.split('\n').map(line => `<span class="${line.startsWith('+') ? 'added' : line.startsWith('-') ? 'removed' : ''}">${esc(line) || ' '}</span>`).join('')}</pre></details>`).join('') || '<div class="inline-empty">本次没有已记录的文件成果。</div>'}<h3>独立验证记录</h3>${node.verification && hasOutput ? `<div class="verification"><div>${icon('terminal')}<strong>核验：${esc(NPCShared.identity(node.verification.actor))}</strong><span class="badge ${NPCStatus.get('verification', node.verification.result).tone}">${esc(NPCStatus.get('verification', node.verification.result).label)} · ${esc(node.verification.version)}</span></div><pre>$ ${esc(node.verification.command)}\n${esc(node.verification.output)}</pre><p class="tiny">原型模拟输出，未实际运行命令。</p></div>` : '<div class="inline-empty">尚无该版本的独立验证记录。不能仅凭回奏放行。</div>'}${node.history?.length ? `<h3>旧版输入与输出 · 封驳保留</h3>${node.history.map(h => `<details class="artifact"><summary>${icon('archive')}旧版 ${esc(h.version)} · 输入 / 输出 / 证据</summary><pre>${esc(JSON.stringify(h, null, 2))}</pre></details>`).join('')}` : ''}</div>`
    const docs = `<div class="drawer-section"><h3>本次诏奏 · ${node.docs.length} 份</h3><p class="small">保留当次署名、时点与原文；派发上下文中的前置诏令见「奉行上下文」。</p>${node.docs.map(d => `<article class="document"><div><span class="doc-tag ${d.type === '封驳' ? 'rejection' : ''}">${esc(d.type)}</span><strong>${esc(NPCShared.identity(d.from))}</strong><span class="mono small">${esc(d.at)}</span></div><pre>${esc(d.text)}</pre></article>`).join('') || '<div class="inline-empty">此档案尚未留存诏奏正文。</div>'}</div>`
    const activity = `<div class="drawer-section"><dl class="node-facts"><dt>承办</dt><dd>${esc(NPCShared.identity(node.role))}</dd><dt>所属轮次</dt><dd>第 ${round.n} 轮</dd><dt>状态</dt><dd>${statusText(nodeStatus)}</dd>${nodeStatus.located ? `<dt>停办定位</dt><dd>停办位置 · 原节点状态：${esc(nodeStatus.original)}</dd>` : ''}<dt>证据版本</dt><dd>${esc(node.version)}</dd><dt>开始</dt><dd>${esc(node.start)}</dd><dt>结束</dt><dd>${esc(node.end)}</dd><dt>工作目录</dt><dd>${esc(selected ? context.cwd || '未记载' : t.cwd)}</dd></dl><h3>${selected ? '当次办差经过' : '本节点流转记录'}</h3>${node.events?.length ? node.events.slice().reverse().map(e => `<article class="node-event"><span class="event-dot"></span><div><div class="event-heading"><strong>${esc(e.action)}</strong><span class="mono small">${esc(e.at)}</span></div><p>${esc(e.detail)}</p><span class="small">${e.action?.startsWith('派发') ? '派发人' : '记事'}：${esc(NPCShared.identity(e.actor))} · 第 ${round.n} 轮 · ${esc(e.version)}</span></div></article>`).join('') : '<div class="inline-empty">此档案尚无关联流转记录。整道旨意的记事可在「起居注」查阅。</div>'}</div>`
    const targets = (node.verification?.targets || []).map(ref => {
      const owner = t.rounds.find(r => r.n === ref.round)?.nodes.find(n => n.id === ref.node)
      const attempt = owner?.attempts?.find(a => a.id === ref.attempt)
      const artifact = attempt?.artifacts?.find(a => a.id === ref.id && attempt.version === ref.version)
      return `<div class="context-item"><span>${esc(owner?.role || ref.node)} · ${esc(owner?.kind || '成果')} · ${esc(ref.version)}<br>${esc(artifact?.name || '成果正文缺失')}</span>${artifact ? button('evidence', '查阅被核验成果', '', 'ghost', `data-task="${esc(t.id)}" data-node="${esc(ref.node)}" data-round="${ref.round}" data-attempt="${esc(ref.attempt)}"`) : ''}</div>`
    }).join('')
    const targetLinks = targets ? `<div class="drawer-section"><h3>本次核验对象</h3><p class="small">按当时轮次、办差与成果版本查阅，旧核验不替代当前版本通过。</p>${targets}</div>` : ''
    const missingInput = '<section class="drawer-section"><h3>当次输入未留存</h3><div class="inline-empty">此办差档案没有保存派发上下文。可查阅已留存的回奏、诏奏及办理经过。</div></section>'
    const content = state.drawerTab === 'input' ? context.source === 'missing' ? missingInput : input + frozenInput : state.drawerTab === 'evidence' ? evidence + targetLinks : state.drawerTab === 'docs' ? docs : activity
    return { content, node, context }
  }
  function drawNode(taskId, nodeId, roundNumber, refresh = false, attemptId = null) {
    const t = taskById(taskId)
    if (!t) { closeOverlay(true); toast('旨意归属已不可用，请查账', { error: true }); return }
    if (t.summaryOnly) {
      ensureDetail(t)
      const body = $('overlay-root').querySelector('.node-detail-panel .drawer-body')
      if (body) {
        rememberDisclosures(body, body.dataset.disclosureScope || '')
        body.innerHTML = NPCShared.pendingTask(t)
      }
      return
    }
    const round = roundNumber ? t.rounds.find(r => r.n === Number(roundNumber)) : t.rounds.at(-1)
    const currentNode = round?.nodes.find(n => n.id === nodeId)
    if (!currentNode) { toast('该证据节点尚未建立'); return }
    if (refresh && attemptId === null) attemptId = state.drawer?.attemptId || ''
    const selected = currentNode.attempts?.find(a => a.id === attemptId)
    if (attemptId && !selected) { toast('该次办差档案缺失，不能改用最新证据'); return }
    const nodeChanged = state.drawer?.nodeId !== nodeId
    state.drawer = { taskId, nodeId, roundNumber: round.n, attemptId: attemptId || '' }
    const groups = NPCShared.nodeArchiveGroups(t, nodeId)
    const archives = []
    const latest = t.rounds.at(-1)
    const content = `<section class="node-archives" data-focus-scope="${esc(`${taskId}/${nodeId}/archives`)}"><div class="node-archives-heading"><h3>办差档案</h3><span class="small">${groups.length} 轮 · ${groups.reduce((total, group) => total + (group.node.attempts?.length || 0), 0)} 次办差</span></div><p class="small">按轮查阅，可同时展开多轮对照；栏目切换档案内容。</p>${groups.map(group => {
      const r = group.round, owner = group.node
      const info = NPCStatus.node(t, r, owner)
      const rows = NPCShared.nodeArchiveRows(owner)
      const roundKey = `round/${r.n}`
      return `<details class="ledger-round node-archive-round" data-archive-round="${r.n}" data-fold="${roundKey}"${r === latest ? ' open' : ''}><summary data-focus-key="${roundKey}"><strong>第 ${r.n} 轮${r === latest ? ' · 本轮' : ' · 留档'}</strong><span class="status-label status-${info.tone}">${esc(info.label)}</span><span class="small">${owner.attempts?.length || 0} 次办差</span>${icon('chevron')}</summary><div class="node-archive-round-body">${owner.carriedFrom ? `<p class="small node-archive-note">本轮沿用第 ${owner.carriedFrom.round} 轮成果，无新办差。${button('ledger-node', '查阅沿用档案', '', 'ghost', `data-task="${esc(t.id)}" data-node="${esc(owner.carriedFrom.node)}" data-round="${owner.carriedFrom.round}" data-attempt="${esc(owner.carriedFrom.attempt || '')}" data-tab="${state.drawerTab}"`)}</p>` : ''}${rows.map(row => {
        const archive = nodeDetailArchive(t, r, owner, row.attempt)
        const foldKey = `round/${r.n}/attempt/${row.key}`
        const contentScope = `${taskId}/${r.n}/${nodeId}/${row.key}/${state.drawerTab}`
        archives.push({ ...archive, foldKey, contentScope })
        const status = row.attempt ? NPCStatus.get('node', archive.node.state) : info
        const defaultOpen = r === latest && (!row.attempt || row.attempt.id === (owner.latestAttempt || owner.attempts?.at(-1)?.id))
        return `<details class="ledger-node node-archive-attempt" data-archive-attempt="${esc(row.key)}" data-fold="${esc(foldKey)}"${defaultOpen ? ' open' : ''}><summary data-focus-key="${esc(foldKey)}"><span class="ledger-node-number mono">${row.ordinal ? String(row.ordinal).padStart(2, '0') : '—'}</span><span class="ledger-node-heading"><strong>${row.attempt ? `第 ${row.ordinal} 次办差` : '节点概况 · 无新办差'}</strong><span class="small">承办：${esc(NPCShared.identity(archive.node.role))}${row.attempt ? ` · ${esc(recordTime(row.attempt.startedAt || row.attempt.start))}` : ''}${row.attempt?.incomplete ? ' · 记录不完整' : row.attempt?.source === 'seed' ? ' · 预置示例' : ''}</span></span><span class="ledger-node-context"><span class="status-label status-${status.tone}">${esc(status.label)}</span><span class="mono small">${esc(archive.node.version)}</span></span>${icon('chevron')}</summary><div class="node-archive-content" data-focus-scope="${esc(contentScope)}" data-archive-content="${esc(foldKey)}">${archive.content}</div></details>`
      }).join('')}</div></details>`
    }).join('')}</section>${state.drawerTab === 'activity' && t.auditPage ? `<section class="drawer-section"><h3>本旨起居记录</h3><p class="small">以下为本旨记事，按需查阅。</p>${auditList(t.audit || [])}${NPCShared.auditFooter(t)}</section>` : ''}`
    const disclosureScope = `${taskId}/${nodeId}/node-archives`
    function prepareArchives(root) {
      root.querySelectorAll('[data-archive-content]').forEach(section => {
        const archive = archives.find(a => a.foldKey === section.dataset.archiveContent)
        prepareArtifactIdentity(section, archive.node, archive.context, archive.contentScope)
        // 外层轮次与办差共用展开状态，内层原文按栏目和版本单独保存。
        section.querySelectorAll('details').forEach(el => {
          el.dataset.fold = `${archive.foldKey}/${state.drawerTab}/${el.dataset.fold || NPCFocus.identity(el.querySelector(':scope > summary'))}`
        })
      })
    }
    const returnLabel = taskDetailReturn || $('overlay-root').querySelector('.task-detail-panel') ? '返回完整奏卷' : '返回办旨流程'
    const html = `<aside class="drawer node-detail-panel" role="dialog" aria-modal="true" aria-labelledby="drawer-title"><header class="drawer-heading"><button class="icon-button drawer-back" data-action="close" aria-label="${returnLabel}" title="${returnLabel}">${icon('chevron-left')}</button><div><h2 id="drawer-title">${esc(currentNode.kind)}<span>${esc(NPCShared.identity(currentNode.role))}</span></h2></div><button class="icon-button" data-action="close-all" aria-label="关闭节点详情">${icon('x')}</button></header><div class="node-detail-layout"><nav class="node-detail-tabs" role="tablist" aria-label="节点详情" aria-orientation="vertical">${[['input', '奉行上下文', 'scroll'], ['evidence', '回奏与成果', 'file'], ['docs', '诏奏原文', 'copy'], ['activity', '办理经过', 'clock']].map(([key, name, glyph]) => `<button id="node-tab-${key}" role="tab" aria-selected="${key === state.drawerTab}" aria-controls="node-detail-content" tabindex="${key === state.drawerTab ? 0 : -1}" data-action="drawer-tab" data-value="${key}">${icon(glyph)}<span>${name}</span></button>`).join('')}</nav><div id="node-detail-content" class="drawer-body" role="tabpanel" aria-labelledby="node-tab-${state.drawerTab}" tabindex="0">${content}</div></div><footer class="drawer-footer">${detailNavigation('node')}<span class="drawer-footer-note">${icon('shield')}保留原文与版本 · 不接受施工方自评替代独立证据</span></footer></aside>`
    if (refresh) {
      const body = $('overlay-root').querySelector('.node-detail-panel .drawer-body')
      const panel = body.closest('.node-detail-panel')
      const focus = NPCFocus.capture(panel)
      const scrollTop = body.scrollTop
      const focusAction = document.activeElement?.dataset.action
      rememberDisclosures(body, body.dataset.disclosureScope || '')
      // 保留面板与菜单 DOM，栏目切换或模拟更新不会重播入场动画。
      const holder = document.createElement('div')
      holder.innerHTML = content
      prepareArchives(holder)
      restoreDisclosures(holder, disclosureScope)
      panel.querySelector('#drawer-title').innerHTML = `${esc(currentNode.kind)}<span>${esc(NPCShared.identity(currentNode.role))}</span>`
      body.replaceChildren(...holder.childNodes)
      body.dataset.disclosureScope = disclosureScope
      // 水平滚动只能在正文已连接、布局可量测时恢复。
      restoreDisclosures(body, disclosureScope)
      body.setAttribute('aria-labelledby', `node-tab-${state.drawerTab}`)
      $('overlay-root').querySelectorAll('.node-detail-tabs [role="tab"]').forEach(tab => {
        const selected = tab.dataset.value === state.drawerTab
        tab.setAttribute('aria-selected', String(selected))
        tab.tabIndex = selected ? 0 : -1
      })
      courtWording($('overlay-root'))
      body.scrollTop = scrollTop
      if (focusAction === 'drawer-tab') $('overlay-root').querySelector('[aria-selected="true"]')?.focus({ preventScroll: true })
      if (focusAction !== 'drawer-tab') NPCFocus.restore(focus, panel, body)
    } else {
      const oldBody = $('overlay-root').querySelector('.node-detail-panel .drawer-body')
      if (oldBody) rememberDisclosures(oldBody, oldBody.dataset.disclosureScope || '')
      openOverlay(html, 'detail')
      const body = $('overlay-root').querySelector('.node-detail-panel .drawer-body')
      body.dataset.disclosureScope = disclosureScope
      prepareArchives(body)
      restoreDisclosures(body, disclosureScope)
      const targetRound = [...body.querySelectorAll('[data-archive-round]')].find(el => Number(el.dataset.archiveRound) === round.n)
      const targetAttempt = targetRound && [...targetRound.querySelectorAll('[data-archive-attempt]')].find(el => el.dataset.archiveAttempt === (attemptId || currentNode.latestAttempt || currentNode.attempts?.at(-1)?.id || 'overview'))
      if (targetRound) targetRound.open = true
      if (targetAttempt) targetAttempt.open = true
      courtWording($('overlay-root'))
      if (attemptId || round !== latest) requestAnimationFrame(() => {
        if (!targetAttempt?.isConnected) return
        targetAttempt.querySelector(':scope > summary')?.focus({ preventScroll: true })
        targetAttempt.scrollIntoView({ block: 'start', behavior: 'auto' })
      })
    }
    syncDetailNavigation($('overlay-root').querySelector('.node-detail-panel'), 'node', round.nodes, nodeId)
    if (refresh && nodeChanged) {
      const body = $('overlay-root').querySelector('.node-detail-panel .drawer-body')
      const targetRound = [...body.querySelectorAll('[data-archive-round]')].find(el => Number(el.dataset.archiveRound) === round.n)
      const targetAttempt = targetRound && [...targetRound.querySelectorAll('[data-archive-attempt]')].find(el => el.dataset.archiveAttempt === (currentNode.latestAttempt || currentNode.attempts?.at(-1)?.id || 'overview'))
      if (targetRound) targetRound.open = true
      if (targetAttempt) targetAttempt.open = true
    }
  }
  async function perform(action, id, options) {
    if (state.busy) return
    state.busy = true
    const labels = { stop: '正在暂缓…', resume: '正在核对续办…', cancel: '正在撤旨…', archive: '正在封存/启封…', tier: '正在改定品级…' }
    const initiating = document.activeElement?.closest('button')
    const original = initiating?.innerHTML
    if (initiating) { initiating.disabled = true; initiating.innerHTML = `<span class="spinner"></span>${labels[action] || '正在办理…'}` }
    const region = initiating?.closest('form,[role="dialog"],.rec-dossier,.canvas-main') || $('view')
    region.setAttribute('aria-busy', 'true')
    $('operation-status').hidden = false
    $('operation-status').textContent = labels[action] || '正在办理…'
    try {
      const t = await NPCAPI.taskAction(id, action, options)
      state.busy = false; closeOverlay(true); render()
      toast({ stop: '暂缓请求已呈交，请以台账为准', archive: t.archived ? '旨意已封存，状态与证据不变' : '旨意已启封', cancel: '撤旨请求已呈交，请以台账为准', resume: '续办请求已呈交，请以台账为准', tier: '旨意品级已改定，必要质量门保留' }[action])
      if (action === 'resume') NPCAPI.run(id, render)
    } catch (error) {
      state.busy = false
      const message = `${error.message}；请查阅当前台账状态后再决定是否重试。`
      if ($('form-error')) $('form-error').textContent = message
      else toast(message, { error: true })
    } finally {
      state.busy = false
      region.removeAttribute('aria-busy')
      $('operation-status').hidden = true
      if (initiating?.isConnected) { initiating.disabled = false; initiating.innerHTML = original }
    }
  }
  function prepareFields(root) {
    root.querySelectorAll('form').forEach(form => { form.noValidate = true })
    root.querySelectorAll('input,textarea,select').forEach(field => {
      if (!field.id) return
      let error = $(`${field.id}-error`)
      if (!error) {
        error = document.createElement('p')
        error.id = `${field.id}-error`
        error.className = 'field-error'
        field.after(error)
      }
      const descriptions = new Set((field.getAttribute('aria-describedby') || '').split(' ').filter(Boolean))
      descriptions.add(error.id)
      if (!field.readOnly && (field.tagName === 'TEXTAREA' || field.tagName === 'INPUT' && ['text', 'search', 'url', 'email', 'tel', 'password'].includes(field.type))) {
        let count = $(`${field.id}-count`)
        if (!count) {
          count = document.createElement('span')
          count.id = `${field.id}-count`
          count.className = 'field-help'
          error.after(count)
        }
        count.textContent = `${field.value.length} 字`
        descriptions.add(count.id)
      }
      field.setAttribute('aria-describedby', [...descriptions].join(' '))
    })
  }
  function validateForm(form) {
    let first
    form.querySelectorAll('input,textarea,select').forEach(field => {
      if (field.disabled || field.readOnly) return
      const invalid = !field.checkValidity() || field.required && !field.value.trim()
      const feedback = $(`${field.id}-error`)
      if (invalid) {
        field.setAttribute('aria-invalid', 'true')
        if (feedback) feedback.textContent = '请填写或选择此项'
        first ||= field
      } else {
        field.removeAttribute('aria-invalid')
        if (feedback) feedback.textContent = ''
      }
    })
    if (first) {
      const section = first.closest('[data-settings-section]')
      if (section) selectSettingsSection(section.dataset.settingsSection)
      first.focus()
    }
    return !first
  }
  document.addEventListener('invalid', event => {
    const section = event.target.closest('#settings-form [data-settings-section]')
    if (section) selectSettingsSection(section.dataset.settingsSection)
  }, true)
  document.addEventListener('focusin', event => {
    const root = $('overlay-root')
    if (root.children.length && !root.contains(event.target)) queueMicrotask(() => {
      if (root.children.length && !root.contains(document.activeElement)) root.querySelector('button:not([disabled]),input:not([disabled]),textarea,select,[tabindex="0"]')?.focus({ preventScroll: true })
    })
  })
  function download(name, text) {
    const url = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }))
    const a = document.createElement('a'); a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove()
    setTimeout(() => URL.revokeObjectURL(url), 1000); toast('已生成模拟记录文件')
  }
  document.addEventListener('click', async event => {
    const internalLink = event.target.closest('a[href^="#"]')
    if (internalLink && document.body.dataset.layout === 'canvas'
      && /^#(?:task|overview)\//.test(internalLink.getAttribute('href'))) {
      event.preventDefault()
      taskDetail(internalLink.getAttribute('href').split('/')[1])
      return
    }
    if (window.NPCUI && internalLink) {
      event.preventDefault()
      location.hash = internalLink.getAttribute('href')
      return
    }
    if (event.target.closest('.overlay-shade')) { closeOverlay(); return }
    const target = event.target.closest('[data-action]')
    if (!target || target.disabled || state.busy && ['new', 'new-role', 'stop', 'resume', 'archive', 'cancel', 'confirm-cancel', 'change-tier'].includes(target.dataset.action)) return
    const a = target.dataset.action, id = target.dataset.id
    if (['retry-board', 'retry-detail', 'load-audit'].includes(a)) {
      target.disabled = true
      try {
        if (a === 'retry-board') await NPCAPI.retryBoard()
        else if (a === 'retry-detail') {
          await NPCAPI.detail(id, true)
          if (state.routeError?.id === id) { state.routeError = null; state.taskId = id; state.route = 'tasks' }
        }
        else await NPCAPI.audit(id)
      } catch (error) { toast(error.message, { error: true }) }
      finally { target.disabled = false; render() }
      return
    }
    if (['resume', 'governance', 'change-tier', 'flow-expand', 'export-task', 'export-report'].includes(a) && taskById(id)?.summaryOnly && NPCAPI.detail) {
      try { await NPCAPI.detail(id) } catch (error) { toast(error.message, { error: true }); return }
    }
    if (a === 'new' || a === 'new-role') newTask(target.dataset.role, target.closest('.variant-composer')?.querySelector('textarea')?.value || '')
    else if (a === 'settings-open') openSettings()
    else if (a === 'close-all') closeOverlay(true)
    else if (a === 'save-settings') {
      if (state.busy) return
      const panel = target.closest('.settings-detail-panel')
      const controls = [...panel.querySelectorAll('button,input,select,textarea')]
      const disabled = controls.map(control => control.disabled)
      state.busy = true
      controls.forEach(control => { control.disabled = true })
      target.textContent = '正在保存…'
      panel.querySelector('#settings-error').textContent = ''
      try {
        await NPCUI.saveSettings()
        state.busy = false
        closeOverlay()
        render()
        toast('朝廷设置已保存')
      } catch (error) {
        panel.querySelector('#settings-error').textContent = `保存失败：${error.message}`
      } finally {
        state.busy = false
        controls.forEach((control, i) => { control.disabled = disabled[i] })
        target.textContent = '保存'
      }
    }
    else if (a === 'settings-tab') selectSettingsSection(target.dataset.value, true)
    else if (a === 'role-config') await openRoleConfig(target.dataset.role)
    else if (a === 'role-default' && roleEditor && !state.busy) {
      const form = $('role-config-form')
      for (const key of ['name', 'duty', 'description', 'instructions', 'prompt']) form.elements[key].value = roleEditor.official[key] ?? ''
      form.elements.model.value = ''
      $('role-config-origin').textContent = '官方配置 · 待保存'
      $('form-error').textContent = ''
      prepareFields(form)
    }
    else if (a === 'close') closeOverlay()
    else if (a === 'task-detail') taskDetail(id)
    else if (a === 'task-previous' || a === 'task-next') {
      const panel = target.closest('.task-detail-panel')
      if (!panel) return
      const rows = taskNavigationRows().slice(0, state.taskLimit)
      const index = rows.findIndex(t => t.id === panel.dataset.task)
      const next = index >= 0 ? rows[index + (a === 'task-previous' ? -1 : 1)] : null
      if (!next) return
      rememberDisclosures(panel.querySelector('.drawer-body'), panel.querySelector('.drawer-body').dataset.disclosureScope || '')
      taskDetailScroll.clear()
      taskDetail(next.id, true)
    }
    else if (a === 'node-previous' || a === 'node-next') {
      const d = state.drawer
      if (!d) return
      const nodes = taskById(d.taskId)?.rounds.find(r => r.n === d.roundNumber)?.nodes || []
      const index = nodes.findIndex(n => n.id === d.nodeId)
      const next = index >= 0 ? nodes[index + (a === 'node-previous' ? -1 : 1)] : null
      if (!next) return
      $('overlay-root').querySelector('.node-detail-panel .drawer-body').scrollTop = 0
      drawNode(d.taskId, next.id, d.roundNumber, true, '')
    }
    else if (a === 'task-detail-tab') {
      const panel = target.closest('.task-detail-panel')
      if (!panel || !['overview', 'evidence', 'flow', 'history'].includes(target.dataset.value)) return
      taskDetailScroll.set(taskDetailTab, panel.querySelector('.drawer-body').scrollTop)
      taskDetailTab = target.dataset.value
      taskDetail(panel.dataset.task, true)
    }
    else if (a === 'open') {
      if (document.body.dataset.layout === 'canvas') taskDetail(id)
      else location.hash = `task/${id}`
    }
    else if (a === 'board-focus') {
      boardListReturn = { id, top: $('view').scrollTop, left: $('view').scrollLeft }
      state.boardId = id
      pendingBoardNavigation = { kind: 'summary', id, target: target.dataset.focusTarget || 'board-summary' }
      const url = new URL(location.href)
      url.searchParams.set('focus', id)
      history.replaceState(null, '', url.href)
      render()
    }
    else if (a === 'board-list') {
      pendingBoardNavigation = { kind: 'list', id: $('view').querySelector('.rec-row.selected')?.dataset.id }
      render()
    }
    else if (a === 'filter') { state.filter = target.dataset.value; state.taskLimit = 50; render(['inbox']) }
    else if (a === 'project-picker') openProjectPicker(target)
    else if (a === 'audit-date-picker') openAuditDates(target)
    else if (a === 'audit-date-day') chooseAuditDay(target.dataset.date)
    else if (a === 'audit-date-shortcut') auditDateShortcut(target.dataset.value)
    else if (a === 'audit-date-nav') {
      const step = Number(target.dataset.value)
      if (![-12, -1, 1, 12].includes(step)) return
      auditDateMonth = new Date(Date.UTC(auditDateMonth.getUTCFullYear(), auditDateMonth.getUTCMonth() + step, 1))
      $('audit-date-popup').innerHTML = auditCalendar()
      $('audit-date-popup').querySelector(`[data-action="audit-date-nav"][data-value="${step}"]`)?.focus({ preventScroll: true })
      schedulePickerPosition()
    }
    else if (a === 'clear-filter') { state.query = ''; state.filter = 'all'; state.project = 'all'; state.taskLimit = 50; syncProjectPicker(); render(['inbox']) }
    else if (a === 'more-tasks') {
      target.disabled = true
      if (NPCAPI.moreTasks && state.taskLimit >= state.data.tasks.length) await NPCAPI.moreTasks()
      state.taskLimit += 50; render()
    }
    else if (a === 'more-audit') { state.auditLimit += 100; render() }
    else if (a === 'role-filter') { state.roleFilter = target.dataset.value; render(['view-roles-']) }
    else if (a === 'detail-tab') { state.detailTab = target.dataset.value; render() }
    else if (a === 'reveal-flow') {
      const section = target.closest('.rec-dossier')?.querySelector('details[data-rec-flow]')
      if (!section) return
      section.open = true
      state.folds[section.dataset.fold] = true
      section.querySelector('summary')?.focus({ preventScroll: true })
      section.scrollIntoView({ block: 'start', behavior: 'auto' })
    }
    else if (a === 'flow-expand') {
      const t = taskById(id), round = t.rounds.find(r => r.n === Number(target.dataset.round))
      if (!round) { toast('该轮次尚未建立'); return }
      state.modal = 'flow'
      openOverlay(`<section class="modal flow-modal" role="dialog" aria-modal="true" aria-labelledby="modal-title"><div class="modal-heading"><div><h2 id="modal-title">办旨流程图 · 第 ${round.n} 轮</h2><p>${esc(round.goal)}</p></div><button class="icon-button" data-action="close" aria-label="关闭流程图">${icon('x')}</button></div><div class="flow-modal-body">${flowDiagram(t, round, 'expanded')}</div><footer class="drawer-footer">${icon('shield')}按本轮查阅节点与证据 · 流程仅为原型模拟</footer></section>`, 'detail')
    }
    else if (a === 'node' || a === 'evidence') { state.drawerTab = a === 'node' ? 'input' : 'evidence'; drawNode(target.dataset.task, target.dataset.node, target.dataset.round, false, target.dataset.attempt || '') }
    else if (a === 'ledger-node') {
      state.drawerTab = ['input', 'evidence', 'docs', 'activity'].includes(target.dataset.tab) ? target.dataset.tab : 'activity'
      drawNode(target.dataset.task, target.dataset.node, target.dataset.round, false, target.dataset.attempt || '')
    }
    else if (a === 'drawer-tab') {
      state.drawerTab = target.dataset.value
      $('overlay-root').querySelector('.drawer-body').scrollTop = 0
      const d = state.drawer
      drawNode(d.taskId, d.nodeId, d.roundNumber, true)
    }
    else if (a === 'check-receipt') {
      if (!intakeReceipt || state.busy) return
      state.busy = true
      target.disabled = true
      target.textContent = '正在查账…'
      try {
        const t = await NPCAPI.lookupTask(intakeReceipt.id)
        state.busy = false
        if (t.receiptPending) { intakeReceipt = t; showIntakeReceipt() }
        else openAcceptedTask(t)
      } catch (error) {
        state.busy = false
        intakeReceipt.warning = error.message
        showIntakeReceipt()
      }
    }
    else if (a === 'knowledge' && window.NPCUI?.knowledgeForm) {
      try { await openKnowledge(id) } catch (error) { toast(error.message) }
    }
    else if (a === 'knowledge-command') await knowledgeCommand(target.dataset.kind, target.dataset.candidate)
    else if (a === 'refresh-capabilities') {
      target.disabled = true
      await NPCAPI.context()
      const section = target.closest('[data-settings-section="execution"],[data-settings-info="execution"]')
      if (section?.isConnected) {
        const template = document.createElement('template')
        template.innerHTML = NPCUI.settings(esc, icon)
        section.innerHTML = template.content.querySelector('[data-settings-section="execution"]').innerHTML
        section.querySelector('[data-action="refresh-capabilities"]').focus({ preventScroll: true })
      }
    }
    else if (a === 'governance' && window.NPCUI?.governanceForm) {
      const t = taskById(id)
      if (!t) return
      state.modal = 'governance'
      openOverlay(modal('办旨裁定', '据实呈交，由所属会话裁定。', NPCUI.governanceForm(t, target.dataset.kind, esc)))
    }
    else if (a === 'resume') resumeModal(taskById(id))
    else if (a === 'stop' || a === 'archive' || a === 'observed') perform(a, id)
    else if (a === 'cancel') {
      state.modal = 'cancel'
      openOverlay(modal('取消当前任务？', '取消后不再自动办理。已有产物与历史审计仍保留。', `<div class="form-body"><p>${esc(taskById(id).title)}</p></div><div class="modal-footer">${button('confirm-cancel', '确认取消', '', 'danger-button', `data-id="${id}"`)}</div>`))
    } else if (a === 'confirm-cancel') perform('cancel', id)
    else if (a === 'change-tier') {
      toast('品级只能在下旨时自定义，受理后不可改')
    } else if (a === 'export-task') {
      target.disabled = true
      try { download(`${id.slice(0, 8)}.json`, JSON.stringify(await NPCAPI.exportTask(id), null, 2)) }
      catch (error) { toast(`导出失败：${error.message}`, 'error') }
      finally { target.disabled = false }
    }
    else if (a === 'export-report') download(`${id.slice(0, 8)}.md`, `# ${taskById(id).title}\n\n${taskById(id).delivery}${window.NPCUI?.context === 'harness' ? '' : '\n\n原型模拟记录，未实际执行。'}`)
    else if (a === 'export-audit') {
      target.disabled = true
      try { download('起居注.json', JSON.stringify(NPCAPI.exportAudit ? await NPCAPI.exportAudit() : state.data.audit, null, 2)) }
      catch (error) { toast(`导出失败：${error.message}`, 'error') }
      finally { target.disabled = false }
    }
  })
  document.addEventListener('input', event => {
    const field = event.target
    if (field.id === 'project-filter-search') { syncProjectPicker(); return }
    const count = $(`${field.id}-count`)
    if (count) count.textContent = `${field.value.length} 字`
    if (field.getAttribute('aria-invalid') === 'true') {
      field.removeAttribute('aria-invalid')
      const error = $(`${field.id}-error`)
      if (error) error.textContent = ''
    }
    if (field.id === 'task-search' || field.dataset.auditFilter) {
      if (field.id === 'task-search') { state.query = field.value; state.taskLimit = 50 }
      else { state.auditFilter[field.dataset.auditFilter] = field.value; state.auditLimit = 100 }
      clearTimeout(searchTimer)
      searchTimer = setTimeout(() => render(['inbox', 'audit-list']), 90)
    }
  })
  document.addEventListener('compositionstart', event => { composing = event.target })
  document.addEventListener('pointerdown', event => { pointers.add(event.pointerId) }, true)
  const releasePointer = event => {
    // 保留 pointerdown 的目标直到浏览器派发 click，迟到读账不能吞掉点击。
    requestAnimationFrame(() => {
      pointers.delete(event.pointerId)
      if (pointers.size || composing?.isConnected || !pendingRender) return
      pendingRender = false
      const reset = [...pendingScrollReset]
      pendingScrollReset.clear()
      render(reset)
    })
  }
  document.addEventListener('pointerup', releasePointer, true)
  document.addEventListener('pointercancel', releasePointer, true)
  window.addEventListener('blur', () => {
    pointers.clear()
    if (!composing?.isConnected && pendingRender) {
      pendingRender = false
      const reset = [...pendingScrollReset]
      pendingScrollReset.clear()
      render(reset)
    }
  })
  document.addEventListener('compositionend', () => {
    composing = null
    // 等最终 input 事件保存文字，再应用组合期间合并的刷新。
    queueMicrotask(() => {
      if (!pendingRender) return
      pendingRender = false
      const reset = [...pendingScrollReset]
      pendingScrollReset.clear()
      render(reset)
    })
  })
  document.addEventListener('change', event => {
    if (event.target.hasAttribute('data-audit-month')) {
      const offset = Number(event.target.dataset.auditMonth)
      const month = Number(event.target.value)
      if (![0, 1].includes(offset) || !Number.isInteger(month) || month < 0 || month > 11) return
      const year = new Date(Date.UTC(auditDateMonth.getUTCFullYear(), auditDateMonth.getUTCMonth() + offset, 1)).getUTCFullYear()
      auditDateMonth = new Date(Date.UTC(year, month - offset, 1))
      $('audit-date-popup').innerHTML = auditCalendar()
      $('audit-date-popup').querySelector(`[data-audit-month="${offset}"]`)?.focus({ preventScroll: true })
      schedulePickerPosition()
      return
    }
    if (event.target.hasAttribute('data-project-all')) { selectProject(null, event.target.checked); return }
    if (event.target.hasAttribute('data-project-option')) { selectProject(event.target.value, event.target.checked); return }
    if (event.target.dataset.auditFilter) {
      if (state.auditFilter[event.target.dataset.auditFilter] === event.target.value) return
      state.auditFilter[event.target.dataset.auditFilter] = event.target.value
      if (event.target.dataset.auditFilter === 'taskId') ensureDetail(taskById(event.target.value))
      state.auditLimit = 100; render(['audit-list']); return
    }
  })
  document.addEventListener('submit', async event => {
    const form = event.target
    if (!['new-form', 'resume-form', 'governance-form', 'tier-form', 'settings-form', 'role-config-form', 'knowledge-form'].includes(form.id)) return
    event.preventDefault()
    if (state.busy) return
    if (!validateForm(form)) return
    const data = new FormData(form)
    if (form.id === 'knowledge-form') {
      const view = knowledgeView
      const content = form.closest('.knowledge-content')
      const controls = [...content.querySelectorAll('button,input,textarea,select')]
      const disabled = controls.map(control => control.disabled)
      state.busy = true
      controls.forEach(control => { control.disabled = true })
      form.setAttribute('aria-busy', 'true')
      content.querySelector('#knowledge-error').textContent = ''
      try {
        const fields = Object.fromEntries(['scenario', 'failure', 'cause', 'solution', 'conditions'].map(key => [key, String(data.get(key) || '').trim()]))
        fields.round = Number(data.get('round'))
        fields.keywords = String(data.get('keywords') || '').split(/[,，]/).map(k => k.trim()).filter(Boolean)
        const candidate = await NPCAPI.knowledge(form.dataset.id, 'propose', fields)
        if (!content.isConnected) return
        view.items = [...new Map([...view.items, candidate].map(c => [c.id, c])).values()]
        content.innerHTML = NPCUI.knowledgeForm(view.task, view, esc)
        content.querySelector('#knowledge-status').textContent = '候选已保存，尚未专审或批准入库。'
      } catch (error) {
        if (content.isConnected) content.querySelector('#knowledge-error').textContent = error.message
      } finally {
        state.busy = false
        controls.forEach((control, i) => { control.disabled = disabled[i] })
        form.removeAttribute('aria-busy')
      }
      return
    }
    if (form.id === 'role-config-form') {
      const fields = Object.fromEntries(['name', 'duty', 'description', 'instructions'].map(key => [key, String(data.get(key) || '').trim()]))
      fields.prompt = String(data.get('prompt') || '')
      fields.model = data.get('model') ? JSON.parse(data.get('model')) : null
      const official = roleEditor.official
      const isDefault = ['name', 'duty', 'description', 'instructions', 'prompt', 'model'].every(key => JSON.stringify(fields[key]) === JSON.stringify(official[key]))
      const controls = [...form.querySelectorAll('button,input,textarea,select')]
      state.busy = true
      controls.forEach(control => { control.disabled = true })
      form.setAttribute('aria-busy', 'true')
      $('form-error').textContent = ''
      try {
        await NPCAPI.saveRoleConfig({ roleId: official.id, sessionId: roleEditor.sessionId,
          fields: isDefault ? null : fields, expectedRevision: roleEditor.config.revision })
        state.busy = false
        closeOverlay()
        render()
        toast(window.NPCUI ? '官员配置已保存，下次派单生效' : '模拟官员配置已保存')
      } catch (error) { $('form-error').textContent = error.message }
      finally {
        state.busy = false
        controls.forEach(control => { control.disabled = false })
        form.removeAttribute('aria-busy')
      }
      return
    }
    if (form.id === 'governance-form') {
      const submit = form.querySelector('button[type="submit"]')
      state.busy = true
      submit.disabled = true
      form.setAttribute('aria-busy', 'true')
      $('form-error').textContent = ''
      $('governance-status').textContent = ''
      try {
        const t = await NPCAPI.detail(form.dataset.id, true)
        const payload = NPCUI.governancePayload(t, form.dataset.kind, data.get('json') || '', data.get('reason') || '')
        await NPCAPI.taskAction(t.id, form.dataset.kind, payload)
        $('governance-status').textContent = '裁定请求已呈交，已重查奏卷。是否准奏、续办或送达，以当前台账为准。'
      } catch (error) {
        $('form-error').textContent = error.message
      } finally {
        state.busy = false
        submit.disabled = false
        form.removeAttribute('aria-busy')
      }
      return
    }
    if (form.id === 'resume-form') {
      perform('resume', form.dataset.id, window.NPCUI ? {} : { confirmed: data.has('confirmed'), reason: data.get('reason') || '' })
      return
    }
    if (form.id === 'tier-form') { perform('tier', form.dataset.id, { tier: data.get('tier') }); return }
    const submit = form.querySelector('button[type="submit"]')
    const original = submit.innerHTML
    submit.disabled = true; submit.innerHTML = '<span class="spinner"></span>正在保存…'; state.busy = true
    form.setAttribute('aria-busy', 'true')
    try {
      if (form.id === 'new-form') {
        const t = await NPCAPI.createTask(Object.fromEntries(data.entries()))
        state.busy = false
        if (t.receiptPending) { intakeReceipt = t; showIntakeReceipt() }
        else openAcceptedTask(t)
      } else {
        if (!String(data.get('cwd')).trim()) throw new Error('请填写默认工作目录')
        await NPCAPI.updateSettings({ cwd: data.get('cwd').trim(), isolation: data.get('isolation'), agents: data.has('agents'), model: data.has('model'), autoCommit: data.has('autoCommit'), theme: NPCVariants.currentAppearance().theme })
        NPCVariants.saveSettings()
        $('settings-error').textContent = ''
        state.busy = false; render(); toast('原型设置已保存，不影响真实宿主')
      }
    } catch (error) {
      state.busy = false
      const feedback = $('form-error') || $('settings-error'); feedback.textContent = error.message
      if (form.id === 'new-form') feedback.scrollIntoView({ block: 'nearest', inline: 'nearest' })
      submit.disabled = false; submit.innerHTML = original
    } finally {
      form.removeAttribute('aria-busy')
      submit.disabled = false; submit.innerHTML = original
    }
  })
  document.addEventListener('keydown', event => {
    const datePopup = event.target.closest('#audit-date-popup')
    if (datePopup && event.key === 'Escape') {
      event.preventDefault()
      datePopup.hidePopover()
      $('audit-date-trigger')?.focus({ preventScroll: true })
      return
    }
    if (datePopup && event.target.dataset.date && ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) {
      event.preventDefault()
      const date = new Date(`${event.target.dataset.date}T00:00:00Z`)
      date.setUTCDate(date.getUTCDate() + ({ ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 })[event.key])
      if (!datePopup.querySelector(`[data-date="${utcDay(date)}"]`)) {
        auditDateMonth = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1))
        datePopup.innerHTML = auditCalendar()
      }
      datePopup.querySelector(`[data-date="${utcDay(date)}"]`)?.focus({ preventScroll: true })
      return
    }
    const projectPopup = event.target.closest('#project-filter-popup')
    if (projectPopup && event.key === 'Escape') {
      event.preventDefault()
      projectPopup.hidePopover()
      $('project-filter-trigger')?.focus({ preventScroll: true })
      return
    }
    if (projectPopup && ['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key) && (event.target.type !== 'search' || ['ArrowUp', 'ArrowDown'].includes(event.key))) {
      event.preventDefault()
      const choices = [...projectPopup.querySelectorAll('input[type="checkbox"]')].filter(input => input.getClientRects().length)
      const index = choices.indexOf(document.activeElement)
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? choices.length - 1 : (index + (event.key === 'ArrowDown' ? 1 : -1) + choices.length) % choices.length
      choices[next]?.focus()
      return
    }
    if (!$('overlay-root').children.length) return
    const tab = event.target.closest('.node-detail-tabs [role="tab"]')
    if (tab) {
      const list = tab.closest('[role="tablist"]')
      const horizontal = list.getAttribute('aria-orientation') === 'horizontal'
      const previous = horizontal ? 'ArrowLeft' : 'ArrowUp'
      const following = horizontal ? 'ArrowRight' : 'ArrowDown'
      if ([previous, following, 'Home', 'End'].includes(event.key)) {
        event.preventDefault()
        const tabs = [...list.querySelectorAll('[role="tab"]')]
        const index = tabs.indexOf(tab)
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : (index + (event.key === following ? 1 : -1) + tabs.length) % tabs.length
        tabs[next].click()
        $('overlay-root').querySelector('.node-detail-tabs [aria-selected="true"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
        return
      }
    }
    if (event.key === 'Escape') { closeOverlay(); return }
    if (event.key === 'Tab') {
      const items = [...$('overlay-root').querySelectorAll('button:not([disabled]),input:not([disabled]),select,textarea,a[href],[tabindex="0"]')].filter(el => el.tabIndex >= 0 && el.getClientRects().length)
      const first = items[0], last = items.at(-1)
      if (!$('overlay-root').contains(document.activeElement)) { event.preventDefault(); (event.shiftKey ? last : first)?.focus() }
      else if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus() }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus() }
    }
  })
  document.addEventListener('toggle', event => {
    if (event.target.id === 'project-filter-popup') $('project-filter-trigger')?.setAttribute('aria-expanded', String(event.newState === 'open'))
    if (event.target.id === 'audit-date-popup') {
      $('audit-date-trigger')?.setAttribute('aria-expanded', String(event.newState === 'open'))
      if (event.newState === 'closed') auditDateStart = ''
    }
  }, true)
  let routeVersion = 0
  async function route() {
    const version = ++routeVersion
    const hash = location.hash.slice(1) || 'tasks'
    if (hash === 'settings') {
      const url = new URL(location.href)
      url.hash = state.taskId ? `${state.taskOverview ? 'overview' : 'task'}/${state.taskId}` : state.route
      history.replaceState(null, '', url.href)
      render()
      openSettings()
      return
    }
    state.routeError = null
    const projectPopup = $('project-filter-popup')
    if (projectPopup?.matches(':popover-open')) projectPopup.hidePopover()
    const datePopup = $('audit-date-popup')
    if (datePopup?.matches(':popover-open')) datePopup.hidePopover()
    let drawerTaskId = ''
    closeOverlay(true)
    state.taskOverview = false
    if (hash.startsWith('task/') || hash.startsWith('overview/')) {
      state.route = 'tasks'
      state.taskId = hash.split('/')[1]
      state.taskOverview = hash.startsWith('overview/') && document.body.dataset.layout === 'recommended'
      state.detailTab = 'flow'
      if (!taskById(state.taskId) && NPCAPI.detail) {
        const id = state.taskId
        try { await NPCAPI.detail(id) }
        catch (error) { if (version === routeVersion) { state.routeError = { id, message: error.message }; toast(error.message, { error: true }) } }
        if (version !== routeVersion) return
      }
      if (!taskById(state.taskId)) { state.taskId = ''; toast('任务不存在，已返回看板') }
      else {
        state.boardId = state.taskId
        if (document.body.dataset.layout === 'canvas') {
          drawerTaskId = state.taskId
          state.taskId = ''
        } else if (state.taskOverview) state.taskId = ''
      }
    }
    else { state.route = ['tasks', 'court', 'morning', 'roles', 'audit'].includes(hash) ? hash : 'tasks'; state.taskId = '' }
    render()
    if (drawerTaskId) taskDetail(drawerTaskId)
    if (!window.NPCUI && new URLSearchParams(location.search).get('settings') === 'appearance') {
      const url = new URL(location.href)
      url.searchParams.delete('settings')
      history.replaceState(null, '', url.href)
      openSettings()
      selectSettingsSection('appearance')
    }
  }
  window.addEventListener('hashchange', route)
  window.addEventListener('npc-data', () => render())
  $('view').innerHTML = '<div class="loading-state"><span class="spinner"></span>正在读取任务台账…</div>'
  hydrateIcons()
  NPCAPI.snapshot().then(() => {
    route()
    document.body.dataset.ready = 'true'
    if (state.data?.storageWarning) toast(state.data.storageWarning)
  }).catch(error => {
    // 首次读取失败也要离开加载态，把失败原因交给用户，而不是留在空白页。
    document.body.dataset.ready = 'true'
    route()
    toast(`台账读取失败：${error?.message || error}`)
  })
})()
