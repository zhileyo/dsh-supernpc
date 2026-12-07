/* 布局只组织视图；节点证据与任务操作继续使用共享交互。 */
(() => {
  window.NPCLayoutBoard = (s, h, design, layout) => {
    const { esc, icon, button, badge, flow } = h
    const selected = s.rows.find(t => t.id === s.boardId) || s.rows[0]
    const empty = `<div class="empty">${icon('search')}<h3>暂无匹配旨意</h3><p>调整筛选，或另下一旨。</p>${button('clear-filter', '清除筛选')}</div>`
    const warning = s.data.storageWarning && !NPCAPI.retryBoard ? `<div class="alert-banner">${icon('alert')}${esc(s.data.storageWarning)}</div>` : ''
    const search = `${icon('search')}<input id="task-search" value="${esc(s.query)}" placeholder="检索完整旨意、项目、目录或承旨官" aria-label="检索旨意">`
    const controls = `<div class="layout-controls">${h.boardFilters(s, false, search)}</div>`
    const actions = t => `<div class="layout-actions">${NPCRecommended.decisionAction(t, h)}${button('task-detail', '查看详情', 'arrow', 'secondary', `data-id="${esc(t.id)}"`)}${button('archive', t.archived ? '启封' : '封存', 'archive', 'ghost', `data-id="${esc(t.id)}"`)}</div>`
    const stop = t => t.stop ? `<div class="layout-stop"><strong>${icon('alert')}${esc(t.stop.reason)}</strong><p>续办条件：${esc(t.stop.condition)}</p></div>` : ''
    const acceptance = t => `<div class="layout-acceptance">${NPCRecommended.acceptanceRows(t, t.rounds.at(-1), h)}</div>`
    const requirement = t => `${NPCShared.requirement(t)}<dl class="layout-facts"><dt>项目</dt><dd>${NPCShared.project(t)}</dd><dt>准许范围</dt><dd>${esc(t.range)}</dd><dt>工作目录</dt><dd class="mono">${esc(t.cwd)}</dd><dt>承旨官</dt><dd>${esc(t.role)} · ${esc(t.tier)}</dd></dl>`
    const head = `<h1 class="sr-only">${esc(layout.name)}</h1>`
      const tabs = `<div class="canvas-task-strip" aria-label="选择画布旨意">${s.rows.map(t => `<button class="${t === selected ? 'selected' : ''}" data-action="board-focus" data-id="${esc(t.id)}" data-focus-target="board-summary" aria-pressed="${t === selected}"><span class="mono">${esc(t.id)} · ${esc(t.tier)}</span><strong>${esc(t.title)}</strong>${NPCShared.project(t)}${badge(t)}</button>`).join('')}</div>`
      const picker = `<section class="canvas-picker panel" aria-label="选旨与筛选">${controls}${selected ? tabs : empty}${h.collectionFooter?.() || ''}</section>`
      if (selected?.summaryOnly) return `${warning}<div class="layout-board layout-canvas">${head}${picker}${NPCShared.pendingTask(selected)}</div>`
      return `${warning}<div class="layout-board layout-canvas">${head}${picker}${selected ? `<section class="canvas-main"><header id="board-summary" tabindex="-1"><div><span class="eyebrow">本轮进程 / ${esc(selected.id)}</span><h2>${esc(selected.title)}</h2></div>${actions(selected)}</header>${stop(selected)}${flow(selected)}</section><div class="canvas-context"><section class="panel"><div class="panel-head"><h2>旨意原文</h2></div><div class="context-body" data-scroll="canvas-requirement-${esc(selected.id)}" tabindex="0" role="region" aria-label="旨意原文，可滚动">${requirement(selected)}</div></section><section class="panel"><div class="panel-head"><h2>验收条陈</h2><span class="small">${selected.acceptance.filter(a => a.state === 'pass').length}/${selected.acceptance.length} 满足</span></div><div class="context-body" data-scroll="canvas-acceptance-${esc(selected.id)}" tabindex="0" role="region" aria-label="验收条陈，可滚动">${acceptance(selected)}</div></section></div>` : ''}</div>`
  }
})()
