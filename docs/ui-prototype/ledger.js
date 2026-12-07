/* 单旨总账为已有档案的只读聚合，不另建台账或推测缺失日期。 */
(() => {
  const timestamp = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(value) && Number.isFinite(Date.parse(value)) ? value : null
  const text = value => typeof value === 'string' ? value : value?.result || ''
  const wording = action => ({ 恢复: '复旨续办', 叫停: '暂缓办旨', 取消: '撤旨', 归档: '封存', 取消归档: '启封', 改级: '改定品级' })[action] || action
  function collect(t, audit = []) {
    const events = new Map()
    const addEvent = (event, context = {}) => {
      if (event.task && event.task !== t.id) return
      const e = { ...context, ...event, task: t.id }
      const id = e.id || `event:${JSON.stringify([e.task, e.round, e.node, e.version, e.timestamp || e.at, e.actor, e.action, e.detail])}`
      const previous = events.get(id)
      if (previous) {
        for (const key of ['round', 'node', 'attempt', 'version']) previous[key] ||= e[key]
        return
      }
      events.set(id, { ...e, id, type: 'action', timestamp: timestamp(e.timestamp), timeLabel: e.at || '时间缺失' })
    }
    audit.filter(e => e.task === t.id).slice().reverse().forEach(e => addEvent(e))
    for (const round of t.rounds) for (const node of round.nodes) {
      const context = { round: round.n, node: node.id, version: node.version }
      for (const event of node.events || []) addEvent(event, context)
      for (const attempt of node.attempts || []) for (const event of attempt.events || []) {
        addEvent(event, { ...context, attempt: attempt.id, version: attempt.version })
      }
    }
    const entries = Array.from(events.values())
    function lifecycle(round, node, attempt, phase, index) {
      const isStart = phase === 'dispatch'
      const candidates = entries.filter(e => e.type === 'action' && e.round === round.n && e.node === node.id && e.attempt === attempt.id)
      const event = candidates.find(e => isStart ? /开办|派发/.test(e.action) : /办结|封驳|叫停|中断办差|预算停机/.test(e.action) && !/重做/.test(e.action))
      const rawTime = isStart ? attempt.startedAt : attempt.finishedAt
      const fields = {
        task: t.id, type: phase, round: round.n, node: node.id, attempt: attempt.id,
        version: attempt.version, role: attempt.role, actor: event?.actor,
        record: attempt, ordinal: index + 1, incomplete: !!attempt.incomplete,
        timestamp: timestamp(rawTime) || event?.timestamp || null,
        timeLabel: rawTime || (isStart ? attempt.start : attempt.end) || '时间缺失'
      }
      if (event) Object.assign(event, fields)
      else entries.push({
        id: `${attempt.id}:${phase}`, action: isStart ? '派发办差' : ({ done: '办差办结', rejected: '封驳', blocked: '办差中断' })[attempt.state] || '旧办差留档',
        detail: isStart ? text(attempt.input?.goal) : attempt.reason || text(attempt.output), ...fields
      })
    }
    for (const round of t.rounds) for (const node of round.nodes) {
      const attempts = node.attempts || []
      attempts.forEach((attempt, index) => {
        lifecycle(round, node, attempt, 'dispatch', index)
        if (attempt.finishedAt || attempt.incomplete || ['done', 'blocked', 'rejected'].includes(attempt.state)) lifecycle(round, node, attempt, 'execution', index)
      })
      // 旧 history 未包含执行 ID，不冒充完整办差；原文仍可在总账展开。
      for (const [index, record] of (node.history || []).entries()) entries.push({
        id: `${t.id}/R${round.n}/${node.id}/legacy-${index}`, task: t.id, type: 'execution',
        action: '旧版快照留存', round: round.n, node: node.id, version: record.version,
        actor: undefined, role: record.role, record, incomplete: true, timestamp: null,
        timeLabel: record.end || record.input?.at || '时间缺失'
      })
    }
    for (const a of t.acceptance) {
      const history = a.evidenceHistory?.length ? a.evidenceHistory : a.evidenceRef ? [a.evidenceRef] : []
      const current = NPCRecords.resolveEvidence(t, a)
      history.forEach((ref, index) => entries.push({
        id: `${t.id}/${a.id}/check-${index + 1}`, task: t.id, type: 'acceptance',
        action: `验收 ${a.id}`, result: ref.state, actor: ref.actor,
        round: ref.round, node: ref.node, attempt: ref.attempt, version: ref.version,
        timestamp: timestamp(ref.at), timeLabel: ref.at || '核验日期缺失',
        criterion: ref.criterion?.text || a.text, verification: ref.verification,
        artifacts: ref.artifacts || [], source: ref.source,
        current: !!current && current.ref.attempt === ref.attempt && current.ref.at === ref.at && current.ref.state === ref.state,
        detail: ref.criterion?.text || a.text
      }))
    }
    if (t.status === 'delivered' && t.delivery) {
      const delivery = entries.filter(e => /^(模拟交付|交付|直答交付)$/.test(e.action)).at(-1)
      if (delivery && !delivery.report) Object.assign(delivery, { report: t.delivery, reportSource: 'current-task' })
    }
    const dated = entries.filter(e => e.timestamp).sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp))
    const undated = entries.filter(e => !e.timestamp)
    return {
      entries: dated, undated,
      counts: { rounds: t.rounds.length, attempts: t.rounds.reduce((sum, r) => sum + r.nodes.reduce((n, node) => n + (node.attempts?.length || 0), 0), 0), records: entries.length }
    }
  }
  function index(t, audit) {
    const ledger = collect(t, audit)
    const project = ({ record, ...entry }) => entry
    return { version: 1, order: 'oldest-first', entries: ledger.entries.map(project), undated: ledger.undated.map(project) }
  }
  function group(t, ledger) {
    const byNode = new Map()
    // 按流程图使用的轮次、节点数组排列；节点 ID 不代表显示序号。
    const rounds = t.rounds.slice().reverse().map(round => ({
      round,
      nodes: round.nodes.map((node, i) => {
        const item = { node, position: i + 1, entries: [], undated: [] }
        byNode.set(JSON.stringify([round.n, node.id]), item)
        return item
      })
    }))
    const unassigned = { entries: [], undated: [] }
    for (const bucket of ['entries', 'undated']) for (const entry of ledger[bucket]) {
      const target = byNode.get(JSON.stringify([entry.round, entry.node]))
      const destination = target || unassigned
      destination[bucket].push(entry)
    }
    return { rounds, unassigned }
  }
  function render(t, audit, h, folds = {}) {
    const { esc, button, icon } = h
    const ledger = collect(t, audit)
    const groups = group(t, ledger)
    function nodeLink(entry, label, tab = 'activity') {
      const round = t.rounds.find(r => r.n === entry.round)
      const node = round?.nodes.find(n => n.id === entry.node)
      if (!node || (entry.attempt && !node.attempts?.some(a => a.id === entry.attempt))) return '<span class="small muted">关联档案缺失</span>'
      if (!entry.attempt && node.carriedFrom && node.carriedFrom.round < round.n) {
        return `<span class="small">沿用第 ${node.carriedFrom.round} 轮已办结成果 ${nodeLink(node.carriedFrom, '查阅沿用档案', tab)}</span>`
      }
      return button('ledger-node', label, '', 'ghost', `data-task="${esc(t.id)}" data-node="${esc(entry.node)}" data-round="${entry.round}" data-attempt="${esc(entry.attempt || '')}" data-tab="${tab}"`)
    }
    const original = value => `<p class="ledger-original" data-original>${esc(text(value))}</p>`
    const docs = items => (items || []).map(d => `<div class="ledger-document"><span class="small">${esc(d.type)} · ${esc(d.from)}</span>${original(d.text)}</div>`).join('')
    function process(e) {
      const record = e.record
      if (!record) return e.type === 'acceptance'
        ? `<dl class="ledger-facts"><dt>核验标准</dt><dd data-original>${esc(e.criterion)}</dd><dt>依据</dt><dd>${e.artifacts.length} 项成果${e.verification ? ' · 已关联验证记录' : ' · 回奏或成果核对'}</dd><dt>结论适用</dt><dd>${e.current ? '当前版本结论' : '历史结论，不作为当前通过证据'}</dd></dl>${nodeLink(e, '查阅该次核验', 'evidence')}`
        : original(e.detail) + (e.report ? `<h5>${e.reportSource === 'current-task' ? '现存交旨回奏（非当时快照）' : '交旨回奏'}</h5>${original(e.report)}` : '') + (e.context?.stop ? original(`停因：${e.context.stop.reason}\n续办条件：${e.context.stop.condition}`) : '') + (e.context ? `<p class="small">旨意状态：${esc(NPCStatus.get('task', e.context.status).label)} · 品级 ${esc(e.context.tier)}</p>` : '') + (e.node ? nodeLink(e, '查阅关联记录') : '')
      const input = record.input
      const output = text(record.output)
      if (e.type === 'dispatch') return `${input ? `<dl class="ledger-facts"><dt>办理目标</dt><dd data-original>${esc(input.goal)}</dd><dt>准许范围</dt><dd data-original>${esc(input.range || '未记录')}</dd><dt>前置与条陈</dt><dd>${input.dependencies?.length || 0} 个前置节点 · ${input.acceptance?.length || 0} 项验收条陈</dd></dl>${docs(input.orders)}${docs(input.rejections)}${input.stop ? original(`停因：${input.stop.reason}\n续办条件：${input.stop.condition}`) : ''}` : '<p class="small">派发输入快照缺失。</p>'}${nodeLink(e, '查阅派发输入', 'input')}`
      return `${output ? original(output) : '<p class="small">尚无办差回奏正文。</p>'}${record.reason ? original(`结束缘由：${record.reason}`) : ''}${e.context?.stop ? original(`停因：${e.context.stop.reason}\n续办条件：${e.context.stop.condition}`) : ''}${docs(record.docs)}${record.artifacts?.length ? `<div class="ledger-artifacts">${record.artifacts.map(a => `<p class="small" data-original>${esc(a.name)} · ${esc(a.summary || a.type)}</p>`).join('')}</div>` : ''}${record.verification ? `<div class="ledger-document"><span class="small">核验：${esc(NPCShared.identity(record.verification.actor))} · ${esc(NPCStatus.get('verification', record.verification.result).label)} · ${esc(record.verification.version)}</span><pre data-original>${esc(record.verification.command)}\n${esc(record.verification.output)}</pre></div>` : ''}${e.attempt ? nodeLink(e, '查阅该次输出与成果', 'evidence') : ''}`
    }
    function row(e) {
      const record = e.record
      const actorLabel = e.type === 'dispatch' ? '派发人' : e.type === 'acceptance' ? '核验' : e.type === 'execution' ? '承办' : '记事'
      const actor = e.type === 'execution' ? record?.role : e.actor
      const info = e.type === 'acceptance' ? NPCStatus.get('acceptance', e.result) : record?.state && e.type === 'execution' ? NPCStatus.get('node', record.state) : null
      const title = e.type === 'dispatch' ? '派发办差' : e.type === 'execution' ? e.incomplete && !record.state ? '旧版快照留存' : '办差结束' : wording(e.action)
      const date = e.timestamp ? new Date(e.timestamp).toLocaleString('zh-CN', { hour12: false }) : `${e.timeLabel} · 日期未记录`
      const brief = e.type === 'dispatch' ? text(record.input?.goal) : e.type === 'execution' ? text(record.output) || record.reason || e.detail : e.detail
      const fold = `${t.id}-ledger-${e.id}`
      return `<li class="ledger-entry" data-ledger-id="${esc(e.id)}"><span class="ledger-dot${info ? ` status-${info.tone}` : ''}" aria-hidden="true"></span><article><header><h4>${esc(title)}${info ? `<span class="status-label status-${info.tone}">${esc(info.label)}</span>` : ''}</h4><time${e.timestamp ? ` datetime="${esc(e.timestamp)}"` : ''}>${esc(date)}</time></header><div class="ledger-meta"><span>${actorLabel}：${esc(NPCShared.identity(actor))}</span>${e.type === 'execution' && e.actor && e.actor !== actor ? `<span>记事：${esc(NPCShared.identity(e.actor))}</span>` : ''}${e.round ? `<span>第 ${e.round} 轮</span>` : ''}${e.version ? `<span>${esc(e.version)}</span>` : ''}${e.ordinal ? `<span>第 ${e.ordinal} 次办差</span>` : ''}${e.incomplete ? '<span>旧记录不完整</span>' : record?.source === 'seed' || e.source === 'seed' ? '<span>预置模拟</span>' : ''}</div>${brief ? `<p class="ledger-original ledger-brief" data-original>${esc(text(brief))}</p>` : ''}<details class="ledger-process" data-fold="${esc(fold)}"${folds[fold] ? ' open' : ''}><summary>过程信息</summary><div>${process(e)}</div></details></article></li>`
    }
    const records = bucket => `${bucket.entries.length ? `<ol class="ledger-timeline">${bucket.entries.map(row).join('')}</ol>` : ''}${bucket.undated.length ? `<section class="ledger-undated${bucket.entries.length ? ' ledger-undated-separated' : ''}" aria-label="日期缺失的留存记录"><p class="small ledger-date-notice">${bucket.undated.length} 条记事未记完整日期，按留存顺序展示。</p><ol class="ledger-timeline">${bucket.undated.map(row).join('')}</ol></section>` : ''}`
    const latest = t.rounds.at(-1)
    const roundGroups = groups.rounds.map(({ round, nodes }) => {
      const roundFold = `${t.id}-ledger-round-${round.n}`
      const count = nodes.reduce((sum, item) => sum + item.entries.length + item.undated.length, 0)
      return `<details class="ledger-round" data-fold="${esc(roundFold)}"${(folds[roundFold] ?? round === latest) ? ' open' : ''}><summary><strong>第 ${round.n} 轮${round === latest ? ' · 本轮' : ' · 留档'}</strong><span class="small">${nodes.length} 个节点 · ${count} 条记事</span>${icon('chevron')}</summary><p class="small ledger-round-goal" data-original>${esc(round.goal)}</p>${nodes.length ? `<ol class="ledger-node-list">${nodes.map(item => {
        const n = item.node
        const info = NPCStatus.node(t, round, n)
        const count = item.entries.length + item.undated.length
        const fold = `${t.id}-ledger-node-${round.n}-${n.id}`
        const active = round === latest && (info.located || ['running', 'blocked', 'rejected'].includes(n.state))
        return `<li><details class="ledger-node" data-ledger-node="${esc(n.id)}" data-ledger-round="${round.n}" data-fold="${esc(fold)}"${(folds[fold] ?? active) ? ' open' : ''}><summary><span class="ledger-node-number mono">${String(item.position).padStart(2, '0')}</span><span class="ledger-node-heading"><strong>${esc(n.kind)}</strong><span class="small">承办：${esc(NPCShared.identity(n.role))}</span></span><span class="ledger-node-context"><span class="status-label status-${info.tone}" title="${esc(info.description)}">${esc(info.label)}</span><span class="small mono">${esc(n.version)}</span><span class="small">${count} 条记事</span></span>${icon('chevron')}</summary><div class="ledger-node-body"><div class="ledger-node-tools"><span class="small">以上为节点当前状态；以下保留历次办差与核验。</span>${nodeLink({ round: round.n, node: n.id }, '查阅流程节点')}</div>${count ? records(item) : `<p class="small ledger-node-empty">${n.state === 'pending' ? '尚未派发，无留存记录。' : '尚无留存记录，可查阅节点现存档案。'}</p>`}</div></details></li>`
      }).join('')}</ol>` : '<p class="small muted">此轮尚无流程节点。</p>'}</details>`
    }).join('')
    const unassignedCount = groups.unassigned.entries.length + groups.unassigned.undated.length
    return `<section class="task-dossier-section task-ledger" aria-label="办旨总账"><header><div><h3>办旨总账</h3><p class="small">${ledger.counts.rounds} 轮 · ${ledger.counts.attempts} 次办差 · ${ledger.counts.records} 条记事</p></div><span class="small">依流程节点查阅 · 模拟档案</span></header>${roundGroups}${unassignedCount ? `<section class="ledger-unassigned" aria-label="未关联流程节点的旨意记事"><header><h4>旨意记事</h4><span class="small">${unassignedCount} 条 · 未关联流程节点</span></header>${records(groups.unassigned)}</section>` : ''}${!groups.rounds.length && !unassignedCount ? '<p class="small muted">尚无办理记录。</p>' : ''}</section>`
  }
  window.NPCLedger = { collect, index, group, render }
})()
