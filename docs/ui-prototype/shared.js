/* 内容格式、图标与通知的唯一来源；不包含任务裁决或宿主能力模拟。 */
(() => {
  const paths = {
    layers: '<path d="m12 3 9 5-9 5-9-5 9-5Z"/><path d="m3 12 9 5 9-5M3 16l9 5 9-5"/>',
    list: '<path d="m3 6 2 2 4-4M3 16l2 2 4-4M13 6h8M13 16h8"/>',
    users: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75"/><circle cx="9" cy="7" r="4"/>',
    scroll: '<path d="M8 21h12a2 2 0 0 0 2-2v-2H10v2a2 2 0 0 1-4 0V5a2 2 0 0 0-4 0v2h4M4 3h14a2 2 0 0 1 2 2v12M10 7h6M10 11h6"/>',
    settings: '<path d="M20 7h-9M14 17H5M5 7H3M21 17h-2"/><circle cx="8" cy="7" r="3"/><circle cx="17" cy="17" r="3"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    search: '<circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/>',
    back: '<path d="m12 19-7-7 7-7M5 12h14"/>',
    arrow: '<path d="M7 17 17 7M7 7h10v10"/>',
    chevron: '<path d="m9 18 6-6-6-6"/>',
    'chevron-left': '<path d="m15 18-6-6 6-6"/>',
    x: '<path d="m18 6-12 12M6 6l12 12"/>',
    check: '<path d="m20 6-11 11-5-5"/>',
    success: '<circle cx="12" cy="12" r="10"/><path d="m8 12 3 3 5-6"/>',
    alert: '<circle cx="12" cy="12" r="10"/><path d="M12 8v4M12 16h.01"/>',
    clock: '<circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/>',
    calendar: '<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M16 3v4M8 3v4M3 11h18M8 15h.01M12 15h.01M16 15h.01M8 18h.01M12 18h.01"/>',
    pause: '<path d="M6 4h4v16H6zM14 4h4v16h-4z"/>',
    play: '<path d="m6 3 14 9-14 9V3Z"/>',
    archive: '<rect x="3" y="3" width="18" height="4" rx="1"/><path d="M5 7v13h14V7M10 12h4"/>',
    folder: '<path d="M20 20H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2Z"/>',
    filter: '<path d="M4 6h16M7 12h10M10 18h4"/>',
    file: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8ZM14 2v6h6M8 13h8M8 17h6"/>',
    branch: '<path d="M6 3v12M18 6a6 6 0 0 1-6 6H6"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="3" r="3"/>',
    terminal: '<path d="m4 17 6-5-6-5M12 19h8"/>',
    shield: '<path d="M12 22s8-4 8-11V5l-8-3-8 3v6c0 7 8 11 8 11Z"/><path d="m9 12 2 2 4-4"/>',
    sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M2 12h2M20 12h2M4.93 4.93l1.42 1.42M17.65 17.65l1.42 1.42M4.93 19.07l1.42-1.42M17.65 6.35l1.42-1.42"/>',
    copy: '<rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
    download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M12 3v12m-5-5 5 5 5-5"/>',
    crown: '<path d="m3 6 4 4 5-7 5 7 4-4-2 12H5L3 6ZM5 21h14"/>',
    dice: '<rect x="3" y="3" width="18" height="18" rx="3"/><path d="M7 7h.01M17 7h.01M12 12h.01M7 17h.01M17 17h.01"/>',
    news: '<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M7 7h10M7 11h4M7 15h10M7 18h10M14 11h3"/>',
  }
  const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])
  const identity = value => typeof value === 'string' && value.trim() ? value.trim() : '未记载'
  // 办差快照独立投影，缺失字段不能借用节点今日成果。
  function nodeArchive(current, attempt) {
    if (!attempt) return current
    return {
      ...attempt, id: current.id, kind: attempt.kind || current.kind,
      role: identity(attempt.role), version: attempt.version || '未记载',
      state: attempt.state || 'pending', start: attempt.start || attempt.startedAt || '未记载',
      end: attempt.end || attempt.finishedAt || '未记载', output: attempt.output || '',
      docs: attempt.docs || [], artifacts: attempt.artifacts || [], events: attempt.events || [],
      history: attempt.history || [], verification: attempt.verification || null,
      input: attempt.input || {
        source: 'missing', requirement: '', goal: '', cwd: '未记载', range: '未记载',
        acceptance: [], orders: [], dependencies: [], rejections: [], stop: null,
      },
    }
  }
  const nodeArchiveGroups = (task, nodeId) => task.rounds.slice().reverse().flatMap(round => {
    const node = round.nodes.find(n => n.id === nodeId)
    return node ? [{ round, node }] : []
  })
  const nodeArchiveRows = node => node.attempts?.length
    ? node.attempts.map((attempt, index) => ({
      key: attempt.id, ordinal: index + 1, attempt, node: nodeArchive(node, attempt),
    }))
    : [{ key: 'overview', ordinal: null, attempt: null, node }]
  const icon = name => `<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths[name] || paths.file}</svg>`
  let timer
  function toast(text, { error = false } = {}) {
    const el = document.getElementById('toast')
    if (!el) return
    clearTimeout(timer)
    el.hidden = false
    el.setAttribute('role', error ? 'alert' : 'status')
    el.replaceChildren(document.createTextNode(text))
    const close = document.createElement('button')
    close.className = 'icon-button'
    close.setAttribute('aria-label', '关闭通知')
    close.innerHTML = icon('x')
    close.addEventListener('click', () => { clearTimeout(timer); el.hidden = true })
    el.append(close)
    if (!error) timer = setTimeout(() => { el.hidden = true }, 3500)
  }
  const projectLabel = task => esc(task.projectName || task.projectId || task.cwd || '项目未记载')
  const projectName = (task, projects = []) => {
    const name = typeof task.projectName === 'string' && task.projectName.trim()
    const registered = projects.find(p => p.id === task.projectId)?.name
    return name || (typeof registered === 'string' && registered.trim()) || '项目未记载'
  }
  const terminology = (label = '朝廷用语与办理说明') => `<details class="ui-help"><summary>${esc(label)}</summary><dl><dt>交旨</dt><dd>整道旨意完成，并留存实际成果与核验证据。</dd><dt>办结 / 通过</dt><dd>办结指一个节点结束；通过指某条标准对指定版本已核验。</dd><dt>待裁 / 停办</dt><dd>待裁需要你确认条件；停办保留成果，补齐所列条件后可续办。</dd><dt>轮次 / 办差 / 版本</dt><dd>一轮包含多次派差；每次办差保存独立原文；版本标识具体成果，旧通过不能放行新版本。</dd></dl></details>`
  const requirement = task => `<p class="layout-requirement" data-original>${esc(task.requirement)}</p>`
  const taskOrigin = (task, { showLabel = true } = {}) => {
    const raw = typeof task.origin === 'string' ? task.origin.trim() : ''
    const label = raw === '/npc' || raw.startsWith('@') ? `快捷输入 · ${raw}` : ['看板下旨', '下旨'].includes(raw) ? '下旨' : raw || '未记载'
    return `<p class="task-origin" data-original title="${esc(raw || '来源未记载')}">${showLabel ? '<span>来源：</span>' : ''}<span>${esc(label)}</span></p>`
  }
  const project = (task, { nameOnly = false, projects = [] } = {}) => `<span class="project-label" title="${esc(nameOnly ? projectName(task, projects) : task.cwd)}">${icon('folder')}${nameOnly ? esc(projectName(task, projects)) : projectLabel(task)}</span>`
  const pendingTask = task => `<section class="panel rec-pending" id="board-summary" tabindex="-1" role="${task.detailError ? 'alert' : 'status'}"><div class="form-body"><h2>${esc(task.title)}</h2><p>${esc(task.detailError || '正在按需读取奏卷正文…')}</p>${task.detailError ? `<button class="button secondary" data-action="retry-detail" data-id="${esc(task.id)}">重试查阅奏卷</button>` : '<span class="spinner"></span>'}</div></section>`
  const auditFooter = task => task.auditPage ? `<div class="collection-footer" role="status"><span>已读取 ${(task.audit || []).length} 条起居记录${task.auditPage.hasMore ? '，尚有历史未读' : '，本次记录已读全'}</span>${task.auditError ? `<p role="alert">${esc(task.auditError)}</p>` : ''}${task.auditPage.hasMore ? `<button class="button secondary" data-action="load-audit" data-id="${esc(task.id)}"${task.auditLoading ? ' disabled' : ''}>${task.auditLoading ? '正在查阅…' : task.auditError ? '重试查阅旧记事' : '再看 100 条旧记事'}</button>` : ''}</div>` : ''
  window.NPCShared = { esc, identity, nodeArchive, nodeArchiveGroups, nodeArchiveRows, icon, toast, terminology, requirement, taskOrigin, project, projectName, pendingTask, auditFooter }
})()
