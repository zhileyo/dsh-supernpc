/* E 推荐方案：只改变阅读层级，任务规则与节点证据仍由共享交互提供。 */
(() => {
  function decisionAction(t, h, style = 'primary') {
    if (t.status !== 'stopped' || t.stop?.kind !== 'breaker') return ''
    const attrs = `data-id="${h.esc(t.id)}"`
    if (window.NPCUI?.context === 'harness') {
      return t.rejectionDecisionAvailable ? h.button('governance', '封驳裁定', 'shield', style, `${attrs} data-kind="revise"`) : ''
    }
    return h.button('resume', '封驳裁定', 'shield', style, attrs)
  }
  function acceptanceRows(t, round, h, label = '证据') {
    const { esc, icon, button } = h
    return t.acceptance.map(a => {
      const info = NPCStatus.get('acceptance', a.state)
      const evidence = NPCRecords.resolveEvidence(t, a)
      const history = a.evidenceHistory || []
      return `<div data-focus-scope="acceptance/${esc(t.id)}/${esc(a.id)}"><span class="acceptance-state ${esc(a.state)}">${icon(info.icon)}</span><span><span data-original>${esc(a.text)}</span><small class="status-label status-${info.tone}">${esc(info.label)} · 模拟</small>${evidence ? `<small>第 ${evidence.ref.round} 轮 · ${esc(evidence.ref.version)} · 核验：${esc(NPCShared.identity(evidence.ref.actor))}<br>办差 ${esc(evidence.ref.attempt.split('/').at(-1))} · ${esc(evidence.ref.at)}</small>` : a.evidenceNotice ? `<small>${esc(a.evidenceNotice)}</small>` : ''}${history.length ? `<details><summary class="small">历次核验 ${history.length}</summary>${history.map(ref => `<p class="small">第 ${ref.round} 轮 · ${esc(ref.version)} · 核验：${esc(NPCShared.identity(ref.actor))} · ${esc(NPCStatus.get('acceptance', ref.state).label)}<br>${esc(ref.at)} · ${ref.artifacts.length} 项成果 ${button('evidence', '查阅该次证据', '', 'ghost', `data-task="${esc(t.id)}" data-node="${esc(ref.node)}" data-round="${ref.round}" data-attempt="${esc(ref.attempt)}"`)}</p>`).join('')}</details>` : ''}</span>${evidence ? button('evidence', label, '', 'ghost', `data-task="${esc(t.id)}" data-node="${esc(evidence.node.id)}" data-round="${evidence.round.n}" data-attempt="${esc(evidence.attempt.id)}"`) : ''}</div>`
    }).join('') || '<p class="rec-empty">验收条陈尚未拟定。</p>'
  }
  function brief(t, h) {
    const { esc, icon, button, badge } = h
    const round = t.rounds.at(-1)
    const nodes = round.nodes
    const terminal = ['delivered', 'canceled'].includes(t.status)
    const halted = !!t.stop && !terminal
    const current = nodes.find(n => n.id === t.stop?.node) || nodes.find(n => ['running', 'blocked', 'rejected'].includes(n.state)) || nodes.find(n => n.state === 'pending')
    const completed = nodes.filter(n => n.state === 'done').length
    const passed = t.acceptance.filter(a => a.state === 'pass').length
    const title = t.status === 'delivered' ? '交旨回奏已保存' : t.status === 'canceled' ? '此旨已撤，历史留档' : halted ? t.stop.reason : current ? `${current.kind} · ${current.role}` : '等待收口'
    const note = halted ? `续办条件：${t.stop.condition}` : t.status === 'delivered' ? '查看详情核对成果与验收证据。' : t.status === 'canceled' ? '已有成果与历次封驳仍可查阅。' : t.status === 'queued' ? '尚未开办，等待奉旨。' : '常规环节自动办理，暂无需裁事项。'
    const attrs = `data-id="${esc(t.id)}"`
    const action = decisionAction(t, h, 'secondary')
    return `<article class="rec-dossier rec-brief" aria-label="旨意概览 ${esc(t.id)}"><header id="board-summary" tabindex="-1"><div class="rec-brief-title-row"><h2 data-original title="${esc(t.title)} · 旨意号 ${esc(t.id)} · ${esc(t.tier)} · ${esc(t.role)}统筹">${esc(t.title)}</h2><div class="rec-brief-actions" role="group" aria-label="旨意操作">${button('task-detail', '查看详情', 'arrow', 'primary', attrs)}${action}</div></div><div class="rec-meta rec-brief-meta"><div class="rec-brief-context">${NPCShared.project(t, { nameOnly: true })}<span class="rec-brief-owner" title="承旨官：${esc(t.role)}">${esc(t.role)}</span><span class="rec-brief-tier" title="旨意品级：${esc(t.tier)}">${esc(t.tier)}</span></div>${badge(t)}</div></header>
      <section class="rec-status${halted ? ' halted' : ''}"><div class="rec-brief-conclusion"><span class="eyebrow">${halted ? '待裁缘由' : terminal ? '事项结果' : '当前办理'}</span><h3>${esc(title)}</h3>${t.rejected ? `<span class="rec-rejection-count" title="累计封驳次数">封驳 ${t.rejected}/3</span>` : ''}</div><p>${esc(note)}</p></section>
      <section class="rec-progress" aria-label="本轮进度概览"><header><div class="rec-brief-progress-label"><h3>第 ${round.n} 轮进度</h3><span>${completed}/${nodes.length} 节点已办结</span></div>${button('flow-expand', '查看流程图', 'branch', 'ghost', `${attrs} data-round="${round.n}"`)}</header>${nodes.length ? `<ol class="rec-steps rec-brief-steps">${nodes.map((n, i) => {
        const info = NPCStatus.node(t, round, n)
        const stopped = info.located
        const active = !terminal && n === current
        return `<li><button class="rec-step ${esc(n.state)}${stopped ? ' halted' : ''}${active ? ' current' : ''}" data-action="node" data-task="${esc(t.id)}" data-node="${esc(n.id)}" data-round="${round.n}" title="${esc(info.description)}" aria-label="第 ${round.n} 轮，第 ${i + 1} 节点，${esc(n.role)} · ${esc(n.kind)}，${esc(info.description)}，查看输入输出"${active ? ' aria-current="step"' : ''}><strong>${esc(n.role)} · ${esc(n.kind)}</strong><span class="status-label status-${info.tone}">${esc(info.label)}</span></button></li>`
      }).join('')}</ol>` : '<p class="rec-empty">尚无办旨节点。</p>'}</section>
      <div class="rec-brief-cards">
        <section class="rec-brief-card" aria-label="旨意原文"><header class="rec-requirement-heading"><h3>旨意原文</h3>${NPCShared.taskOrigin(t)}</header><div class="rec-brief-card-body" data-scroll="requirement-${esc(t.id)}" tabindex="0" role="region" aria-label="旨意原文正文">${t.requirement ? NPCShared.requirement(t) : '<p class="rec-empty">尚无旨意原文。</p>'}</div></section>
        <section class="rec-brief-card" aria-label="验收条陈"><header><h3>验收条陈</h3><span class="small"><b class="mono">${passed}/${t.acceptance.length}</b> 已通过 · 模拟</span></header><div class="rec-brief-card-body" data-scroll="acceptance-${esc(t.id)}" tabindex="0" role="region" aria-label="验收条陈正文"><div class="layout-acceptance">${acceptanceRows(t, round, h, '查看证据')}</div></div></section>
      </div>
      </article>`
  }
  function dossierActions(t, h) {
    const { button, esc } = h
    const attrs = `data-id="${esc(t.id)}"`
    const governance = window.NPCUI?.governanceActions ? NPCUI.governanceActions(t, esc) : ''
    const active = !['delivered', 'canceled'].includes(t.status)
    const decision = active ? governance + (window.NPCUI?.context === 'harness' ? '' : decisionAction(t, h, 'ghost')) : ''
    return `${t.raw?.task?.notification?.state === 'pending' && NPCAPI.detail ? button('observed', '交旨已阅', 'check', 'secondary', attrs) : ''}${button('archive', t.archived ? '启封' : '封存', 'archive', 'ghost', attrs)}${button('export-task', '导出旨意档案', 'download', 'ghost', attrs)}${decision}${active ? button('cancel', '撤旨', '', 'ghost danger-text', attrs) : ''}`
  }
  function dossier(t, s, h, full = false, inModal = false) {
    if (t.summaryOnly) return NPCShared.pendingTask(t)
    if (!full) return brief(t, h)
    const { esc, icon, button, badge, flow, report, auditList } = h
    const round = t.rounds.at(-1)
    const nodes = round.nodes
    const current = nodes.find(n => n.id === t.stop?.node) || nodes.find(n => ['running', 'blocked', 'rejected'].includes(n.state)) || nodes.find(n => n.state === 'pending')
    const completed = nodes.filter(n => n.state === 'done')
    const last = completed.at(-1)
    const attrs = `data-id="${esc(t.id)}"`
    const open = (key, fallback = false) => (s.folds?.[`${t.id}-${key}`] ?? fallback) ? 'open' : ''
    const ledger = () => NPCLedger.render(t, s.data.audit, h, s.folds) + NPCShared.auditFooter(t)
    const nodeLink = (n, text) => n ? button('node', text, 'arrow', 'secondary', `data-task="${esc(t.id)}" data-node="${esc(n.id)}" data-round="${round.n}"`) : ''
    const halted = !!t.stop && !['delivered', 'canceled'].includes(t.status)
    const terminal = ['delivered', 'canceled'].includes(t.status)
    const overview = `<section class="rec-progress task-progress" aria-label="本轮进度概览"><header><div><h3>第 ${round.n} 轮进度</h3><span>${completed.length}/${nodes.length} 节点已办结</span></div>${inModal ? button('task-detail-tab', '查看办旨进程', 'branch', 'ghost', 'data-value="flow"') : button('reveal-flow', '展开流程图', 'branch', 'secondary', `${attrs} aria-controls="rec-flow-${esc(t.id)}"`)}</header>${nodes.length ? `<ol class="rec-steps">${nodes.map((n, i) => {
      const info = NPCStatus.node(t, round, n)
      const stopped = info.located
      const active = !terminal && n === current
      const gate = ['初审', '复审', '前置评审', '验收'].includes(n.kind)
      return `<li><button class="rec-step ${esc(n.state)}${stopped ? ' halted' : ''}${active ? ' current' : ''}" data-action="node" data-task="${esc(t.id)}" data-node="${esc(n.id)}" data-round="${round.n}" title="${esc(info.description)}" aria-label="第 ${round.n} 轮，第 ${i + 1} 节点，${esc(n.role)} · ${esc(n.kind)}，${esc(info.description)}，查看输入与输出"${active ? ' aria-current="step"' : ''}><span class="task-step-heading"><span class="rec-step-number mono">${String(i + 1).padStart(2, '0')}${gate ? icon('shield') : ''}</span><span class="status-label status-${info.tone}">${esc(info.label)}</span></span><strong>${esc(n.kind)}</strong><span class="task-step-role">${esc(n.role)}</span></button></li>`
    }).join('')}</ol>` : '<p class="rec-empty">尚无办旨节点，等待拆解诏令。</p>'}${inModal ? '' : `<p class="rec-progress-note">${t.status === 'canceled' ? '已撤旨，保留停止时的节点状态。' : '点节点查阅输入输出；完整流程与历次封驳在下方展开。'}</p>`}</section>`
    const label = t.status === 'delivered' ? '交旨结果' : t.status === 'canceled' ? '撤旨留档' : halted ? '待裁缘由' : t.status === 'queued' ? '等待奉行' : '当前办理'
    const title = t.status === 'delivered' ? '交旨回奏与证据' : t.status === 'canceled' ? '此旨已撤，记录保留' : halted ? t.stop.reason : current ? `${current.kind} · ${current.role}` : '本轮已办结，等待收口'
    const note = t.status === 'delivered' ? '以下为模拟交旨记录，成果与逐项核验可继续查阅。' : t.status === 'canceled' ? '已有成果与历次封驳仍可追溯。' : halted ? `续办条件：${t.stop.condition}` : t.status === 'queued' ? '尚未开办；奉旨后按既定流程办理。' : '常规环节自动办理；需要介入时会列明停因与前置条件。'
    const action = decisionAction(t, h)
    const artifacts = new Map()
    if (t.tier !== '直答') for (const n of completed) for (const a of n.output?.artifacts || n.artifacts || []) artifacts.set(`${a.name}-${n.version}`, { ...a, node: n })
    const evidence = `<section class="rec-section"><header><h3>成果与核验</h3><span class="small">本轮版本 · 模拟证据</span></header>${artifacts.size ? `<div class="rec-files">${Array.from(artifacts.values()).map(a => `<div><span>${icon('file')}<strong class="mono">${esc(a.name)}</strong><small>${esc(a.node.version)} · ${esc(a.node.kind)} · ${esc(a.summary || a.type || '成果')}</small></span>${button('evidence', '查阅成果', '', 'ghost', `data-task="${esc(t.id)}" data-node="${esc(a.node.id)}" data-round="${round.n}"`)}</div>`).join('')}</div>` : `<p class="rec-empty">${t.tier === '直答' ? '直答回奏见交旨结果，不要求文件成果。' : '尚无本轮已办结节点的成果记录。'}</p>`}<div class="layout-acceptance">${acceptanceRows(t, round, h)}</div></section>`
    const latest = last ? (typeof last.output === 'string' ? last.output : last.output?.result) || last.docs.filter(d => d.type === '回奏').map(d => d.text).join('\n') || '此节点已办结，尚无可读取回奏正文。' : '尚无已办结节点的回奏。'
    if (inModal) {
      const files = artifacts.size ? `<div class="rec-files">${Array.from(artifacts.values()).map(a => `<div><span>${icon('file')}<strong class="mono">${esc(a.name)}</strong><small>${esc(a.node.version)} · ${esc(a.node.kind)} · ${esc(a.summary || a.type || '成果')}</small></span>${button('evidence', '查阅', '', 'ghost', `data-task="${esc(t.id)}" data-node="${esc(a.node.id)}" data-round="${round.n}"`)}</div>`).join('')}</div>` : `<p class="rec-empty">${t.tier === '直答' ? '直答成果为承办回奏，无文件成果。' : '尚无本轮已办结节点的成果记录。'}</p>`
      const passed = t.acceptance.filter(a => a.state === 'pass').length
      const record = t.delivery && t.status === 'delivered'
      const tabs = {
        overview: `<div class="task-dossier-meta" title="旨意号：${esc(t.id)}"><div class="rec-brief-context">${NPCShared.project(t, { nameOnly: true })}<span class="rec-brief-owner" title="承旨官：${esc(t.role)}">${esc(t.role)}</span><span class="rec-brief-tier" title="旨意品级：${esc(t.tier)}">${esc(t.tier)}</span></div>${badge(t)}</div>
          <section class="task-current${halted ? ' halted' : ''}"><div><div class="task-current-label"><span class="small">${label}</span>${t.rejected ? `<span class="rec-rejection-count" title="累计封驳次数">封驳 ${t.rejected}/3</span>` : ''}</div><h3>${esc(title)}</h3>${halted ? `<p>续办条件：${esc(t.stop.condition)}</p>` : ''}</div><div class="layout-actions">${action}${!terminal ? nodeLink(current, '查阅当前节点') : ''}</div></section>
          ${overview}
          <div class="task-dossier-columns"><section class="task-dossier-section"><header class="rec-requirement-heading"><h3>旨意原文</h3>${NPCShared.taskOrigin(t)}</header><p class="rec-output" data-original>${esc(t.requirement) || '尚无旨意原文。'}</p></section><section class="task-dossier-section"><header><h3>本轮目标与范围</h3></header><dl class="task-scope"><dt>本轮目标</dt><dd data-original>${esc(round.goal)}</dd><dt>准许范围</dt><dd data-original>${esc(t.range)}</dd><dt>工作目录</dt><dd class="mono" data-original>${esc(t.cwd)}</dd></dl></section></div>`,
        evidence: `<div class="task-dossier-columns"><div><section class="task-dossier-section"><header><h3>${record ? '交旨回奏' : '最近回奏'}</h3>${record ? button('export-report', '下载回奏', 'download', 'ghost', attrs) : nodeLink(last, '查阅原文')}</header>${!record && last ? `<p class="small task-source">${esc(last.kind)} · ${esc(last.role)} · ${esc(last.version)} · 第 ${round.n} 轮</p>` : ''}<p class="rec-output" data-original>${esc(record ? t.delivery : latest)}</p></section><section class="task-dossier-section"><header><h3>本轮成果</h3><span class="small">${artifacts.size} 项</span></header>${files}</section></div>
          <section class="task-dossier-section"><header><h3>验收条陈</h3><span class="small">${passed}/${t.acceptance.length} 已通过 · 模拟</span></header><div class="layout-acceptance">${acceptanceRows(t, round, h)}</div></section></div>`,
        flow: `<div class="task-dossier-flow">${flow(t)}</div>`,
        history: `<section class="task-receipt" aria-label="受理信息"><dl><div><dt>旨意号</dt><dd class="mono">${esc(t.id)}</dd></div><div><dt>来源</dt><dd>${NPCShared.taskOrigin(t, { showLabel: false })}</dd></div></dl></section>${ledger()}<section class="task-dossier-section"><header><h3>护栏用量</h3><span class="small">封驳 ${t.rejected}/3</span></header><div class="task-budget">${[['模型调用', t.budget.calls, t.budget.maxCalls], ['Token', t.budget.tokens, t.budget.maxTokens], ['办理步骤', t.budget.steps, t.budget.maxSteps]].map(([name, used, limit]) => `<div><span class="small">${name}</span><strong class="mono">${used.toLocaleString()}<small> / ${limit.toLocaleString()}</small></strong></div>`).join('')}</div></section>`
      }
      return `<div class="task-dossier">${tabs[s.taskDetailTab] || tabs.overview}</div>`
    }
    return `<article class="rec-dossier panel${full ? ' rec-full' : ''}"><header id="board-summary" tabindex="-1"><div class="desk-row-meta"><span class="mono small">${esc(t.id)} · ${esc(t.tier)} · 第 ${round.n} 轮</span>${badge(t)}</div><h2>${esc(t.title)}</h2><div class="rec-meta"><span>${esc(t.role)}统筹</span><span>${esc(t.origin)}</span><span>封驳 ${t.rejected}/3</span></div></header>
      <section class="rec-status${halted ? ' halted' : ''}"><span class="eyebrow">${label}</span><h3>${esc(title)}</h3><p>${esc(note)}</p><div class="layout-actions">${action}${nodeLink(current, '查阅当前节点')}${!full ? `<a class="text-link" href="#task/${esc(t.id)}">展开奏卷 ${icon('arrow')}</a>` : ''}</div></section>
      ${overview}
      ${t.status === 'delivered' ? report(t) : `<section class="rec-section"><header><h3>最近回奏</h3>${nodeLink(last, '查阅原文')}</header><p class="rec-output">${esc(latest)}</p></section>`}
      ${evidence}
      <details id="rec-flow-${esc(t.id)}" class="rec-fold" data-rec-flow data-fold="${esc(t.id)}-flow" ${open('flow')}><summary>办旨进程<span>本轮 ${round.n} · ${nodes.length} 个节点 · 历次封驳留档</span></summary>${flow(t)}</details>
      <details class="rec-fold" data-fold="${esc(t.id)}-requirement" ${open('requirement')}><summary>旨意原文与准许范围<span>保留原文</span></summary><div class="rec-section"><p class="layout-requirement">${esc(t.requirement)}</p><dl class="layout-facts"><dt>准许范围</dt><dd>${esc(t.range)}</dd><dt>工作目录</dt><dd class="mono">${esc(t.cwd)}</dd><dt>本轮目标</dt><dd>${esc(round.goal)}</dd></dl></div></details>
      <details class="rec-fold" data-fold="${esc(t.id)}-history" ${open('history')}><summary>办旨总账<span>全轮次 · 办理经过与过程信息</span></summary><div class="rec-section">${ledger()}<div class="rec-budget"><span>调用 ${t.budget.calls}/${t.budget.maxCalls}</span><span>Token ${t.budget.tokens.toLocaleString()}/${t.budget.maxTokens.toLocaleString()}</span><span>步骤 ${t.budget.steps}/${t.budget.maxSteps}</span></div></div></details>
      ${inModal ? '' : `<footer class="rec-dossier-footer">${dossierActions(t, h)}</footer>`}</article>`
  }
  function listTime(value) {
    if (!value) return { label: '时间未记载', original: '' }
    if (/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value)) return { label: value, original: value }
    const date = typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/.test(value) ? new Date(value) : null
    if (!date || !Number.isFinite(date.getTime())) return { label: '时间待核', original: String(value) }
    return {
      label: date.toLocaleString('zh-CN', { ...(date.getFullYear() === new Date().getFullYear() ? {} : { year: 'numeric' }), month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }),
      original: `${date.toLocaleString('zh-CN', { hour12: false })} · ${value}`,
      datetime: date.toISOString()
    }
  }
  function board(s, h) {
    const { esc, icon, button, badge } = h
    // 待裁与在办优先，平铺列表中同类旨意保持由新到旧。
    const rows = s.rows
    const selected = rows.find(t => t.id === s.boardId) || rows[0]
    const row = t => {
      const time = listTime(t.updated)
      const halted = h.needsRuling(t)
      const waiting = t.status === 'queued' && t.stop?.kind === 'conflict'
      const current = t.status === 'running' ? t.rounds?.at(-1)?.nodes.find(n => n.state === 'running')?.kind : ''
      const hint = halted ? t.stop?.reason || '查阅停因后续办' : current ? `正在${current}` : ''
      return `<button class="rec-row${t === selected ? ' selected' : ''}" data-action="board-focus" data-id="${esc(t.id)}" aria-pressed="${t === selected}" aria-label="${esc(t.title)}，${esc(NPCStatus.get('task', t.status).label)}，旨意号 ${esc(t.id)}"><span class="rec-row-heading"><strong class="task-title" data-original title="${esc(t.title)}">${esc(t.title)}</strong>${badge(t)}</span>${hint ? `<span class="rec-row-hint${waiting ? ' rec-wait-copy' : halted ? ' rec-stop-copy' : ''}" title="${esc(hint)}" data-original>${icon(waiting ? 'clock' : halted ? 'alert' : 'branch')}<span>${esc(hint)}</span></span>` : ''}<span class="rec-row-footer"><span class="rec-row-context"><span class="rec-row-project">${NPCShared.project(t, { nameOnly: true, projects: s.data.projects || [] })}</span><span class="rec-row-tier">${esc(t.tier)}</span><span class="rec-row-role" title="${esc(t.role)} · 旨意号 ${esc(t.id)}">${esc(t.role)}</span></span><time${time.datetime ? ` datetime="${esc(time.datetime)}"` : ''} title="${esc(time.original || time.label)}">${esc(time.label)}</time></span></button>`
    }
    const nothing = !s.data.tasks.length
    // 台账为空与筛选无结果是两种情形，文案与出口不同；两者都只画一处空状态，不在列表和预览里各画一次。
    const empty = `<div class="empty">${icon(nothing ? 'scroll' : 'search')}<h3>${nothing ? '还没有旨意' : '暂无匹配旨意'}</h3><p>${nothing ? '写下目标，自动办理、独立评审与验收结果都会汇集在这里。' : '调整筛选，或另下一旨。'}</p>${nothing ? button('new', '下旨', 'plus', 'primary') : button('clear-filter', '清除筛选')}</div>`
    const search = `${icon('search')}<input id="task-search" value="${esc(s.query)}" placeholder="检索旨意、项目或承旨官" aria-label="检索旨意" title="可检索完整旨意、编号、项目、目录和承旨官">`
    const controls = `<div class="rec-controls">${h.boardFilters(s, true, search)}</div>`
    const warning = s.data.storageWarning && !NPCAPI.retryBoard ? `<div class="alert-banner">${icon('alert')}${esc(s.data.storageWarning)}</div>` : ''
    if (!rows.length) return `<div class="layout-recommended">${warning}<h1 class="sr-only">办旨工作台</h1>${controls}<div class="rec-empty-board">${empty}${h.collectionFooter?.() || ''}</div><p class="layout-footnote">先看待裁，再看结果；流程与原文按需展开。示例成果与核验仅用于原型演示。</p></div>`
    return `<div class="layout-recommended">${warning}<h1 class="sr-only">办旨工作台</h1><div class="rec-grid"><section class="rec-inbox" aria-label="朝务诏令簿"><div class="rec-inbox-tools">${controls}</div><div class="rec-list" data-scroll="inbox" tabindex="0" role="region" aria-label="旨意列表，可滚动">${rows.map(row).join('')}</div>${h.collectionFooter?.() || ''}</section><div class="rec-preview">${button('board-list', '返回旨意列表', 'back', 'ghost rec-list-return')}${dossier(selected, s, h)}</div></div><p class="layout-footnote">先看待裁，再看结果；流程与原文按需展开。示例成果与核验仅用于原型演示。</p></div>`
  }
  window.NPCRecommended = { board, dossier, brief, dossierActions, acceptanceRows, decisionAction }
})()
