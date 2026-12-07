/* 朝堂议政：只投影规则层已裁决的场次，界面负责点将、上谕与呈现，不自行推进状态。 */
(function () {
  const { esc, icon, toast } = window.NPCShared
  const clock = value => {
    const at = Date.parse(value)
    if (!Number.isFinite(at)) return ''
    const minutes = Math.max(0, Math.round((Date.now() - at) / 60000))
    return minutes < 1 ? '刚刚' : minutes < 60 ? `${minutes} 分钟前` : `${Math.round(minutes / 60)} 小时前`
  }
  const phaseText = { running: '议事中', ready: '待散朝', concluded: '已散朝' }
  const labels = { title: '议题', prompt: '缘起', note: '上谕' }
  const state = { officials: null, title: '', prompt: '', rounds: 2, note: '', advancing: false, cancelling: false, busy: false, error: '', fields: {}, fate: '', opening: false }
  // 仅本地外观偏好，不写入朝议场次或触发业务 API。
  const widthKey = 'npc-court-width'
  let widthShare = .55
  try {
    const saved = Number(window.localStorage.getItem(widthKey))
    if (Number.isFinite(saved) && saved >= .3 && saved <= .7) widthShare = saved
  } catch {}
  let widthLayout = null
  let widthObserver = null
  let widthDrag = null
  function saveWidth() {
    try { window.localStorage.setItem(widthKey, String(widthShare)) } catch {}
  }
  function widthBounds(layout) {
    const available = layout.getBoundingClientRect().width - 20
    return { available, min: Math.max(.3, 420 / available), max: Math.min(.7, 1 - 340 / available) }
  }
  function endWidthDrag() {
    if (!widthDrag) return
    const { handle, pointer } = widthDrag
    widthDrag = null
    handle.dataset.dragging = 'false'
    handle.parentElement?.classList.remove('is-resizing')
    if (handle.hasPointerCapture?.(pointer)) handle.releasePointerCapture(pointer)
    saveWidth()
  }
  function applyWidth() {
    const layout = widthLayout
    const handle = layout?.querySelector('[data-court-splitter]')
    if (!layout?.isConnected || !handle || !window.getComputedStyle) return
    const { available, min, max } = widthBounds(layout)
    if (window.getComputedStyle(handle).display === 'none' || available < 760) {
      endWidthDrag()
      return
    }
    const share = Math.min(max, Math.max(min, widthShare))
    layout.style.setProperty('--court-left', `${available * share}px`)
    layout.style.setProperty('--court-right', '1fr')
    handle.setAttribute('aria-valuemin', String(min * 100))
    handle.setAttribute('aria-valuemax', String(max * 100))
    handle.setAttribute('aria-valuenow', String(share * 100))
    handle.setAttribute('aria-valuetext', `站位 ${Math.round(share * 100)}%，议事 ${100 - Math.round(share * 100)}%`)
  }
  function syncWidth(active) {
    const layout = active ? document.querySelector('.court-layout') : null
    if (layout !== widthLayout) {
      endWidthDrag()
      widthObserver?.disconnect()
      widthObserver = null
      widthLayout = layout
      if (layout && typeof ResizeObserver !== 'undefined') {
        widthObserver = new ResizeObserver(applyWidth)
        widthObserver.observe(layout)
      }
    }
    applyWidth()
  }
  document.addEventListener('pointerdown', event => {
    const handle = event.target.closest?.('[data-court-splitter]')
    if (!handle || event.button !== 0 || !event.isPrimary) return
    syncWidth(true)
    if (!widthLayout || window.getComputedStyle(handle).display === 'none') return
    const { available } = widthBounds(widthLayout)
    if (available < 760) return
    event.preventDefault()
    endWidthDrag()
    handle.focus({ preventScroll: true })
    widthDrag = { handle, pointer: event.pointerId, x: event.clientX, left: widthLayout.firstElementChild.getBoundingClientRect().width }
    handle.setPointerCapture(event.pointerId)
    handle.dataset.dragging = 'true'
    widthLayout.classList.add('is-resizing')
  })
  document.addEventListener('pointermove', event => {
    if (!widthDrag || widthDrag.pointer !== event.pointerId) return
    const { available, min, max } = widthBounds(widthLayout)
    widthShare = Math.min(max, Math.max(min, (widthDrag.left + event.clientX - widthDrag.x) / available))
    applyWidth()
  })
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
    document.addEventListener(type, event => {
      if (widthDrag?.pointer === event.pointerId) endWidthDrag()
    })
  }
  window.addEventListener('blur', endWidthDrag)
  window.addEventListener('resize', applyWidth)
  document.addEventListener('dblclick', event => {
    if (!event.target.closest?.('[data-court-splitter]')) return
    endWidthDrag()
    widthShare = .55
    saveWidth()
    applyWidth()
  })
  document.addEventListener('keydown', event => {
    if (!event.target.closest?.('[data-court-splitter]')) return
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End', 'Enter'].includes(event.key)) return
    syncWidth(true)
    if (!widthLayout) return
    const { available, min, max } = widthBounds(widthLayout)
    if (available < 760) return
    event.preventDefault()
    const step = event.shiftKey ? .05 : .02
    const current = Math.min(max, Math.max(min, widthShare))
    widthShare = event.key === 'Enter' ? .55 : event.key === 'Home' ? min : event.key === 'End' ? max
      : Math.min(max, Math.max(min, current + (event.key === 'ArrowLeft' ? -step : step)))
    saveWidth()
    applyWidth()
  })
  let historyList = null
  let historyFocus = null
  let historyScroll = 0
  let historyRequest = 0
  let overlayOwner
  document.addEventListener('npc-overlay-change', () => {
    historyRequest += 1
    historyList = null
    historyFocus = null
    overlayOwner = undefined
  })
  // 简化班列：三省在前、六部随后、外协最后；左右每翼固定一列。
  const seatOrder = ['zhongshu', 'menxia', 'shangshu', 'libu_hr', 'hubu', 'libu', 'bingbu', 'xingbu', 'gongbu', 'taishi', 'yushi', 'hanlin']
  const guestIds = ['taishi', 'yushi', 'hanlin']
  let help = null
  let helpKind = ''
  let helpOwner
  function helpTrigger() { return document.querySelector(`[data-court="${helpKind}"]`) }
  function positionHelp() {
    if (!help?.matches(':popover-open')) return
    const trigger = helpTrigger()
    if (!trigger) { help.hidePopover(); return }
    trigger.setAttribute('aria-expanded', 'true')
    const rect = trigger.getBoundingClientRect()
    const width = help.offsetWidth, height = help.offsetHeight
    const left = Math.max(12, Math.min(rect.right - width, window.innerWidth - width - 12))
    const below = rect.bottom + 8
    const top = below + height <= window.innerHeight - 12 ? below : Math.max(12, rect.top - height - 8)
    help.style.left = `${left}px`
    help.style.top = `${Math.min(top, Math.max(12, window.innerHeight - height - 12))}px`
  }
  function showHelp(kind, court) {
    if (!help) {
      help = document.createElement('section')
      help.id = 'court-help'
      help.className = 'court-help-popover'
      help.setAttribute('popover', 'auto')
      help.setAttribute('role', 'region')
      help.setAttribute('aria-labelledby', 'court-help-title')
      help.addEventListener('toggle', event => {
        helpTrigger()?.setAttribute('aria-expanded', String(event.newState === 'open'))
      })
      document.body.append(help)
      window.addEventListener('resize', positionHelp)
      document.addEventListener('scroll', positionHelp, true)
    }
    const opened = help.matches(':popover-open')
    if (opened) help.hidePopover()
    if (opened && kind === helpKind) { helpTrigger()?.focus({ preventScroll: true }); return }
    helpTrigger()?.setAttribute('aria-expanded', 'false')
    helpKind = kind
    help.dataset.kind = kind
    helpOwner = context()?.sessionId
    const body = kind === 'recruit' ? guestChoices(court) : kind === 'guide'
      ? '<p>钦定议题，点选至少两位官员，逐官奏对后散朝留纪。</p><p>开殿时锁定名单与百官配置。自动议事由宿主后台办理，离页仍继续；「停步」取消在途奏对，已确认奏对保留，待取消确认后可续议。</p><p>模型不可用时保留拟对与降级缘由；朝议与纪要不代表办旨真实交付。</p>' + scopeText()
      : court.roster.filter(o => o.id !== 'taizi').map(o => `<section class="court-duty"><h3>${esc(o.name)} <span class="small">${esc(o.role)}</span></h3><p>${esc(o.duty)}</p></section>`).join('')
    help.innerHTML = `<header><h3 id="court-help-title">${kind === 'recruit' ? '召外协' : kind === 'guide' ? '议政须知' : '官员职掌'}</h3><button type="button" class="icon-button" data-court="help-close" aria-label="关闭浮层">${icon('x')}</button></header><div class="court-help-body">${body}</div>`
    help.showPopover()
    positionHelp()
    help.querySelector('button')?.focus({ preventScroll: true })
  }
  let readState = 'idle'
  let readError = ''
  const valid = court => court && Array.isArray(court.roster) && Array.isArray(court.topics)
    && Array.isArray(court.sessions) && court.positions && typeof court.positions === 'object'
  // 失败保持停止态；只有显式重试能再次读取，重绘不能重置读取状态。
  async function pull() {
    if (readState === 'loading' || state.busy) return
    readState = 'loading'
    readError = ''
    if (window.NPCAppRender) window.NPCAppRender()
    try {
      if (!api() || typeof api().court !== 'function' || typeof api().read !== 'function') {
        throw new Error('宿主朝议读取能力未就绪，请打开当前会话并确认插件已加载')
      }
      const result = await api().court('view')
      if (!valid(result?.court) || !view()) throw new Error(readError || '朝议名册或台账快照缺失，请重取名册')
      readState = 'ready'
    } catch (error) {
      readState = 'failed'
      readError = error instanceof Error ? error.message : String(error)
    } finally {
      if (window.NPCAppRender) window.NPCAppRender()
    }
  }

  const api = () => window.NPCAPI
  const canAct = () => typeof api()?.court === 'function'
  function context() {
    try { return api()?.read?.()?.courtContext }
    catch { return null }
  }
  function scopeText() {
    const value = context()
    if (!value) return ''
    return `<p class="small">作用范围（只读）：项目 ${esc(value.projectName || '未提供')} · 会话 ${esc(value.sessionId || '未打开')} · 目录 <span class="mono">${esc(value.cwd || '未提供')}</span>；沿用宿主会话权限。</p>`
  }
  function guidance() {
    if (!canAct() || typeof api()?.read !== 'function') return '宿主朝议能力未就绪；请确认插件已加载，再点「重取名册」。'
    if (/无会话|没有.*会话|会话.*(?:未打开|不存在)/.test(readError) || context()?.sessionId === '') {
      return '请先在宿主添加或选择工作区并打开会话，再点「重取名册」。'
    }
    return '朝议名册尚未读到；可点「重取名册」重试。若读取被拒绝，请检查当前会话权限。'
  }
  function fieldAttrs(key) {
    return `id="court-${key}" data-court-input="${key}" aria-invalid="${Boolean(state.fields[key])}" aria-describedby="court-${key}-count court-${key}-error"`
  }
  function fieldHelp(key) {
    return `<span class="small" id="court-${key}-count">${state[key].length} 字</span><span class="small field-error court-error" id="court-${key}-error" role="alert">${esc(state.fields[key] || '')}</span>`
  }
  function fieldError(key, required) {
    if (required && !state[key].trim()) return `请先填写${labels[key]}`
    return ''
  }
  function validate(keys) {
    for (const key of keys) state.fields[key] = fieldError(key, key !== 'prompt')
    const first = keys.find(key => state.fields[key])
    if (!first) return true
    if (window.NPCAppRender) window.NPCAppRender()
    document.getElementById(`court-${first}`)?.focus()
    return false
  }
  function serviceError(text) {
    state.error = text
    toast(text, { error: true })
    if (window.NPCAppRender) window.NPCAppRender()
  }
  function view() {
    try {
      const court = api() && typeof api().read === 'function' ? api().read()?.court : null
      return valid(court) ? court : null
    } catch (error) {
      readError = error instanceof Error ? error.message : String(error)
      return null
    }
  }
  function picked(court) {
    if (!state.officials) state.officials = (court.defaults || []).slice()
    return state.officials.filter(id => id !== 'taizi' && court.roster.some(o => o.id === id))
  }
  function guestChoices(court) {
    const selected = picked(court)
    return `<p class="small">按需召入，再点即可退下。</p>${court.roster.filter(o => guestIds.includes(o.id)).map(o => `<button type="button" class="court-guest-choice" data-court="toggle" data-id="${esc(o.id)}" aria-pressed="${selected.includes(o.id)}"><span><strong>${esc(o.name)}</strong><span class="small">${esc(o.duty)}</span></span><span class="small court-guest-status">${selected.includes(o.id) ? '已召入' : '召入'}</span></button>`).join('')}`
  }
  async function act(action, payload) {
    const cancel = action === 'cancel'
    if (cancel ? state.cancelling : state.busy) return
    if (cancel) state.cancelling = true
    else state.busy = true
    if (!cancel) state.advancing = action === 'advance'
    state.error = ''
    if (window.NPCAppRender) window.NPCAppRender()
    try {
      if (!canAct()) throw new Error('宿主朝议操作能力未就绪；请确认插件已加载，缓存仍可阅读。')
      const result = await api().court(action, payload || {})
      if (result && result.markdown) return result.markdown
      return result
    } catch (e) {
      serviceError(e instanceof Error ? e.message : String(e))
      return null
    } finally {
      if (cancel) state.cancelling = false
      else { state.busy = false; state.advancing = false }
      if (window.NPCAppRender) window.NPCAppRender()
    }
  }
  function seat(official, court, session, place) {
    const on = session ? session.officials.includes(official.id) : picked(court).includes(official.id)
    const speaking = session && session.execution?.status !== 'interrupted' && session.phase !== 'concluded' && session.statements.length % Math.max(1, session.officials.length) === session.officials.indexOf(official.id) && on && session.phase === 'running'
    const disabled = Boolean(session) || state.busy
    return `<button type="button" class="court-seat${on ? ' on' : ''}${speaking ? ' speaking' : ''}" data-court="toggle" data-id="${esc(official.id)}"
      aria-pressed="${on}" ${disabled ? 'disabled' : ''} style="--seat:${esc(official.color)};--seat-row:${place[0]};--seat-column:${place[1]}"
      title="${esc(`${official.name} · ${official.role}\n职掌：${official.duty}\n性格：${official.personality}`)}">
      <span class="court-seat-name">${esc(official.name)}</span>
      <span class="court-seat-role">${esc(official.role)}</span>
    </button>`
  }
  function stage(court, session) {
    const on = session ? session.officials.length : picked(court).length
    const priority = id => {
      const index = seatOrder.indexOf(id)
      return index < 0 ? seatOrder.length : index
    }
    const selected = session ? session.officials : picked(court)
    const officials = court.roster.filter(o => o.id !== 'taizi' && (!guestIds.includes(o.id) || selected.includes(o.id)))
      .sort((a, b) => priority(a.id) - priority(b.id))
    const arranged = officials.map((o, index) => {
      const place = [1 + Math.floor(index / 2), index % 2 ? 3 : 1]
      return { official: o, place }
    })
    const endRank = Math.max(1, ...arranged.map(item => item.place[0])) + 1
    return `<section class="panel court-stage-panel" id="court-stage-card">
      <div class="panel-head"><h2>金殿站位</h2><div class="court-stage-tools">${session ? '' : `<button type="button" class="text-link" data-court="recruit" aria-controls="court-help" aria-expanded="false"${state.busy ? ' disabled' : ''}>召外协</button>`}<button type="button" class="text-link" data-court="duties" aria-controls="court-help" aria-expanded="false">官员职掌</button><span class="badge">上殿 ${on} 人</span></div></div>
      <div class="court-stage" role="group" aria-label="上殿官员">
        <div class="court-throne"><span aria-hidden="true">${icon('crown')}</span><b>皇帝</b></div>
        <div class="court-officials-grid"><div class="court-aisle" style="--aisle-end:${endRank}" aria-hidden="true"><span>御道</span></div>${arranged.map(item => seat(item.official, court, session, item.place)).join('')}</div>
      </div>
      <div class="court-stage-foot"><p class="small">${session ? '本场名单已锁定，不能再点将；散朝后点「再开一议」重新选择。' : '点选官员上殿，至少两位方能开殿。'}</p></div>
    </section>`
  }
  function guideButton() {
    return `<button type="button" class="text-link" data-court="guide" aria-controls="court-help" aria-expanded="false">${icon('scroll')}议政须知</button>`
  }
  const canReopen = session => session?.phase === 'concluded' || session?.execution?.status === 'interrupted'
  function opening(court) {
    return `<section class="panel court-talk-panel court-opening-panel">
      <div class="panel-head"><h2>钦定议题</h2>${guideButton()}</div>
      <div class="court-opening-body" data-scroll="court-opening-body" tabindex="0" role="region" aria-label="议题与缘起">
      <div class="court-form">
        <label class="field court-title-field" for="court-title"><span>议题（必填）</span><input ${fieldAttrs('title')} required value="${esc(state.title)}" placeholder="写下要议之事">${fieldHelp('title')}</label>
        <label class="field court-rounds"><span>轮次</span><select data-court-input="rounds">${[1, 2, 3, 4].map(n => `<option value="${n}"${n === state.rounds ? ' selected' : ''}>${n} 轮</option>`).join('')}</select></label>
        <label class="field court-prompt-field" for="court-prompt"><span>缘起</span><textarea ${fieldAttrs('prompt')} rows="2" placeholder="交代背景与要议之事（可留白）">${esc(state.prompt)}</textarea>${fieldHelp('prompt')}</label>
      </div>
      ${court.topics.length ? `<section class="court-reference-topics" aria-labelledby="court-reference-title"><h3 id="court-reference-title">参考议题</h3><div class="court-topics">
        ${court.topics.slice(0, 2).map((topic, index) => `<button type="button" class="court-topic" data-court="topic" data-index="${index}">
          <strong>${esc(topic.title)}</strong><span class="small">${esc(topic.prompt)}</span></button>`).join('')}
      </div></section>` : ''}
      ${state.fate ? `<p class="court-fate">${icon('dice')} ${esc(state.fate)}</p>` : ''}
      </div>
      <div class="court-opening-footer">
      <div class="court-actions">
        <button type="button" class="button primary" data-court="start"${picked(court).length < 2 || state.busy || !canAct() ? ' disabled' : ''}>${icon('play')}开殿议事</button>
        <button type="button" class="button secondary" data-court="fate"${state.busy || !canAct() ? ' disabled' : ''}>${icon('dice')}掷个天命</button>
      </div>
      ${picked(court).length < 2 ? '<p class="small court-warn">至少点选两位官员上殿。</p>' : ''}
      ${state.error ? `<p class="small field-error court-error" role="alert">${esc(state.error)}</p>` : ''}
      </div>
    </section>`
  }
  function says(session) {
    if (!session.statements.length) return '<p class="inline-empty">尚未开言，请点「下一位奏对」。</p>'
    const groups = []
    for (const statement of session.statements) {
      if (!groups.length || groups[groups.length - 1].round !== statement.round) groups.push({ round: statement.round, statements: [], errors: [] })
      const group = groups[groups.length - 1]
      group.statements.push(statement)
      if (statement.error) {
        let shared = group.errors.find(item => item.error === statement.error && item.mode === statement.mode)
        if (!shared) { shared = { error: statement.error, mode: statement.mode, statements: [] }; group.errors.push(shared) }
        shared.statements.push(statement)
      }
    }
    const source = s => s.mode === 'llm' ? '亲奏' : ['sim', 'local'].includes(s.mode) ? '拟对' : '未标来源'
    return `<div class="court-round-records">${groups.map(group => `<section class="court-round-record"><h3>第 ${esc(group.round ?? '未标')} 轮<span class="small">${group.statements.length} 条奏对</span></h3><ol class="court-says">${group.statements.map(s => `<li class="court-say">
      <div class="court-say-body">
        <div class="court-say-head"><strong>${esc(s.name)}</strong>
          <span class="small court-say-meta">${esc(s.role)} · ${esc(clock(s.at))}</span>
          <span class="small court-say-source">${source(s)}</span>
        </div>
        <p>${esc(s.text)}</p>
      </div>
    </li>`).join('')}</ol>${group.errors.length ? `<section class="court-source-notes"><ul>${group.errors.map(item => `<li><p>降级缘由：${esc(item.error)}</p><span class="small">${source(item)} · ${item.statements.map(s => `${esc(s.name)}（${esc(s.role)} · 第 ${esc(s.round ?? '未标')} 轮 · ${esc(s.at)}）`).join('；')}</span></li>`).join('')}</ul></section>` : ''}</section>`).join('')}</div>`
  }
  function notes(session) {
    if (!session.emperorNotes.length) return ''
    return `<div class="court-notes"><h3>上谕</h3>${session.emperorNotes.map(n => `<p class="court-note">${icon('crown')} ${esc(n.text)}<span class="tiny">${esc(clock(n.at))}</span></p>`).join('')}</div>`
  }
  function sessionPanel(court, session) {
    const done = session.phase === 'concluded'
    const running = session.phase === 'running'
    const execution = session.execution || { status: 'idle', automatic: false }
    const inFlight = execution.status === 'running' || execution.status === 'cancelling'
    const blocked = inFlight || execution.status === 'interrupted'
    const stopping = state.cancelling || execution.status === 'cancelling'
    const speaker = running && Number.isInteger(session.cursor) && session.cursor >= 0 && session.officials.length
      ? court.roster.find(o => o.id === session.officials[session.cursor % session.officials.length]) : null
    const live = session.statements.filter(s => s.mode === 'llm').length
    const simulated = session.statements.filter(s => ['sim', 'local'].includes(s.mode)).length
    const unknown = session.statements.length - live - simulated
    return `<section class="panel court-talk-panel court-session-panel">
      <div class="panel-head">
        <h2>${esc(session.topic.title)}</h2>
        <div class="court-session-tools">${guideButton()}<span class="badge${done || execution.status === 'interrupted' ? '' : ' court-badge-live'}">${execution.status === 'interrupted' ? '中断待核' : phaseText[session.phase] || session.phase}</span></div>
      </div>
      <div class="court-session-status">${running && execution.status !== 'interrupted' ? `<strong>${speaker ? `${state.advancing ? '正在奏对' : '候奏'}：${esc(speaker.name)}` : '等待下一位奏对'}</strong>` : ''}<p class="small court-session-meta">第 ${session.round} / ${session.maxRounds} 轮 · ${session.officials.length} 位官员 · ${session.statements.length} 条奏对${live ? ` · ${live} 条亲奏` : ''}${simulated ? ` · ${simulated} 条拟对` : ''}${unknown ? ` · ${unknown} 条未标来源` : ''}</p></div>
      ${state.fate ? `<p class="court-fate" role="status">${icon('dice')} ${esc(state.fate)}</p>` : ''}
      <div class="court-scroll" data-scroll="court-says-${esc(session.id)}" tabindex="0" role="region" aria-label="奏对、上谕与纪要">${session.topic.prompt ? `<section class="court-session-context"><h3>议题缘起</h3><p class="court-topic-prompt">${esc(session.topic.prompt)}</p></section>` : ''}${says(session)}${notes(session)}${session.summary ? `<div class="court-summary"><div class="court-summary-head"><h3>散朝纪要</h3><span class="badge">${session.summary.mode === 'llm' ? '门下省亲拟' : '本地归拢'}</span></div><p>${esc(session.summary.text)}</p></div>` : ''}</div>
      <div class="court-session-footer">
      ${done || execution.status === 'interrupted' ? '' : `<div class="court-form court-note-composer">
        <label class="field" for="court-note">上谕（可选）</label>
        <div class="court-note-controls"><textarea ${fieldAttrs('note')} rows="1" placeholder="补充上谕，Enter 呈交 · Shift+Enter 换行">${esc(state.note)}</textarea>
        </div>${fieldHelp('note')}
      </div>`}
      <div class="court-actions">
        ${running ? `<button type="button" class="button primary" data-court="advance"${state.busy || blocked || !canAct() ? ' disabled' : ''}>${icon('arrow')}下一位奏对</button>
        <button type="button" class="button secondary" data-court="auto"${!canAct() || stopping || execution.status === 'interrupted' || state.busy && !state.advancing && !inFlight ? ' disabled' : ''}>${icon(inFlight || state.advancing ? 'pause' : 'play')}${stopping ? '待取消确认' : inFlight || state.advancing ? '停步' : '自动议事'}</button>` : ''}
        ${done ? '' : `<button type="button" class="button ${running ? 'ghost' : 'primary'}" data-court="conclude"${state.busy || blocked || !canAct() ? ' disabled' : ''}>${icon('archive')}散朝</button>`}
        ${!running && !done && inFlight ? `<button type="button" class="button secondary" data-court="cancel"${stopping || !canAct() ? ' disabled' : ''}>${stopping ? '待取消确认' : '停步'}</button>` : ''}
        <button type="button" class="text-link court-copy-record" data-court="markdown" data-id="${esc(session.id)}"${state.busy || !canAct() ? ' disabled' : ''}>${icon('copy')}${session.summary ? '复制纪要' : '复制议政记录'}</button>
        ${done || execution.status === 'interrupted' ? '<button type="button" class="button primary" data-court="new">再开一议</button>' : ''}
      </div>
      ${!done && (blocked || state.advancing) ? `<p class="small" role="status">${execution.status === 'interrupted' ? '宿主已中断，原调用结束未确认；本场保留待核，不再重派。可点「再开一议」，旧奏卷仍可查阅。' : stopping ? '已停后续步骤，正在取消在途调用；待取消确认后可续议，迟到结果不入奏卷。' : execution.automatic ? '宿主后台自动议事中，离开本页仍继续；停步将取消在途调用。' : '当前奏对仍在途，可停步取消；已确认奏对保留。'}</p>` : ''}
      ${execution.error ? `<p class="small court-error" role="status">${esc(execution.error)}</p>` : ''}
      ${state.error ? `<p class="small field-error court-error" role="alert">${esc(state.error)}</p>` : ''}
      </div>
    </section>`
  }
  const pastSessions = court => court.sessions.filter(s => s.phase === 'concluded')
  function drawer(title, body, back = false, footer = '') {
    return `<section class="drawer court-drawer" role="dialog" aria-modal="true" aria-labelledby="court-drawer-title">
      <header class="drawer-heading">${back ? `<button type="button" class="icon-button drawer-back" data-court="history-back" aria-label="返回往期场次">${icon('chevron-left')}</button>` : ''}<div><h2 id="court-drawer-title">${esc(title)}</h2></div><button type="button" class="icon-button" data-action="close" aria-label="关闭朝议抽屉">${icon('x')}</button></header>
      <div class="drawer-body court-archive-body">${body}</div>
      <footer class="drawer-footer"><span class="small">${back ? '往期议政 · 原文留档 · 只读' : '朝堂议政'}</span>${footer}</footer>
    </section>`
  }
  function history(court) {
    const sessions = pastSessions(court)
    const rows = sessions.slice().reverse().map(s => `<li><button type="button" class="court-history-row" data-court="history-detail" data-id="${esc(s.id)}">
      <div><strong>${esc(s.topic.title)}</strong><span class="small">${esc(s.id)} · ${esc(s.executionStatus === 'interrupted' || s.execution?.status === 'interrupted' ? '中断待核' : phaseText[s.phase] || s.phase)} · 奏对 ${Array.isArray(s.statements) ? s.statements.length : s.statements} 条 · 起于 ${esc(clock(s.createdAt))}</span></div>${icon('chevron')}
    </button></li>`).join('')
    return drawer(`往期场次 · ${sessions.length} 场`, sessions.length ? `<ul class="court-history-list">${rows}</ul>` : '<p class="inline-empty">尚无往期场次。</p>')
  }
  function archive(session, court) {
    const participants = session.officials.map(id => (session.roster || court.roster).find(o => o.id === id)?.name || id)
    return drawer(session.topic.title, `<p class="small">${esc(session.id)} · ${esc(session.execution?.status === 'interrupted' ? '中断待核' : phaseText[session.phase] || session.phase)} · ${session.maxRounds} 轮 · 上殿 ${session.officials.length} 人</p>
      <section class="court-archive-section"><h3>议题缘起</h3><p data-original>${esc(session.topic.prompt || '未留缘起')}</p><p class="small">上殿官员：${participants.map(esc).join('、')}</p></section>
      <section class="court-archive-section"><h3>逐官奏对</h3>${session.statements.length ? says(session) : '<p class="inline-empty">本场未留奏对。</p>'}</section>
      ${notes(session)}
      ${session.summary ? `<section class="court-summary"><div class="court-summary-head"><h3>散朝纪要</h3><span class="badge">${session.summary.mode === 'llm' ? '门下省亲拟' : session.summary.mode === 'local' ? '本地归拢' : esc(session.summary.mode)}</span></div><p data-original>${esc(session.summary.text)}</p></section>` : '<p class="inline-empty">本场未留纪要。</p>'}`,
      true, `<button type="button" class="button ghost" data-court="markdown" data-id="${esc(session.id)}"${!canAct() ? ' disabled' : ''}>${icon('copy')}复制纪要</button>`)
  }
  async function readArchive(id) {
    const request = ++historyRequest
    const owner = context()?.sessionId
    window.NPCOverlay.replace(drawer('查阅议政原文', '<p role="status">正在取本场议政原文…</p>', true))
    try {
      const result = await api().court('view', { sessionId: id })
      if (request !== historyRequest || !historyList || !window.NPCOverlay.panel() || owner !== context()?.sessionId) return
      const session = result?.session
      if (session?.id !== id || !session.topic || !Array.isArray(session.officials) || !Array.isArray(session.statements) || !Array.isArray(session.emperorNotes)) throw new Error('本场议政原文不完整，请重试查阅')
      window.NPCOverlay.replace(archive(session, view()))
    } catch (error) {
      if (request !== historyRequest || !historyList || !window.NPCOverlay.panel() || owner !== context()?.sessionId) return
      window.NPCOverlay.replace(drawer('议政原文未取到', `<p class="court-error" role="alert">${esc(error instanceof Error ? error.message : String(error))}</p><button type="button" class="button secondary" data-court="history-retry" data-id="${esc(id)}">重试查阅</button>`, true))
    }
  }
  function page() {
    let court = view()
    if (!court) {
      if (readState === 'idle') void pull()
      return `<div class="menu-page court-page"><section class="page-intro reveal">
        <p class="eyebrow">朝堂议政</p><h1 class="big-serif">金殿尚未布置</h1>
        <p class="small">${readState === 'loading' ? '正在向宿主台账取朝议名册。' : guidance()}</p>
        ${readError ? `<p class="small court-error" role="alert">${esc(readError)}</p>` : ''}
        <button type="button" class="button secondary" data-court="retry"${readState === 'loading' || state.busy ? ' disabled' : ''}>${readState === 'loading' ? '取册中…' : '重取名册'}</button>
      </section></div>`
    }
    const session = state.opening && canReopen(court.session) ? null : court.session
    if (!session && court.configuredRoster) court = { ...court, roster: court.configuredRoster }
    return `<div class="menu-page court-page${session ? '' : ' court-opening'}">
      <section class="page-intro court-intro reveal">
        <div class="court-intro-heading"><h1 class="big-serif">开殿议事 · 逐官奏对</h1><div class="court-intro-tools"><button type="button" class="text-link court-history-trigger" data-court="history">${icon('archive')}往期场次（${pastSessions(court).length}）</button></div></div>
        <p class="small">钦定议题 · 点将上殿 · 奏对议事 · 散朝留纪</p>
        ${!canAct() ? '<p class="small field-error">宿主朝议操作能力未就绪；请确认插件已加载。缓存仍可阅读，能力恢复后再操作。</p>' : ''}
      </section>
      <div class="court-layout" style="--court-left:${widthShare * 100}fr;--court-right:${(1 - widthShare) * 100}fr">
        ${stage(court, session)}
        <div class="court-splitter" data-court-splitter role="separator" tabindex="0" aria-label="调整金殿站位与议事宽度" aria-orientation="vertical" aria-controls="court-stage-card" aria-valuemin="30" aria-valuemax="70" aria-valuenow="${Math.round(widthShare * 100)}" title="拖动调整宽度 · 双击恢复 55:45 · 左右键微调，Enter 恢复默认"></div>
        ${session ? sessionPanel(court, session) : opening(court)}
      </div>
    </div>`
  }

  document.addEventListener('click', async event => {
    const target = event.target.closest && event.target.closest('[data-court]')
    if (!target) return
    event.preventDefault()
    const action = target.dataset.court
    if (target.disabled) return
    if (action === 'help-close') { help?.hidePopover(); helpTrigger()?.setAttribute('aria-expanded', 'false'); helpTrigger()?.focus({ preventScroll: true }); return }
    if (action === 'retry') { await pull(); return }
    const court = view()
    if (!court && action !== 'history') return
    if (action === 'recruit' && (state.busy || court.session && !(state.opening && canReopen(court.session)))) return
    if (action === 'guide' || action === 'duties' || action === 'recruit') {
      showHelp(action, court)
      return
    }
    if (action === 'history-back') {
      historyRequest += 1
      if (historyList) {
        window.NPCOverlay.replace(historyList)
        historyList.querySelector('.drawer-body').scrollTop = historyScroll
        historyFocus?.focus({ preventScroll: true })
      }
      return
    }
    if (action === 'history-detail' || action === 'history-retry') {
      if (action === 'history-detail') {
        historyList = window.NPCOverlay.panel()
        historyScroll = historyList.querySelector('.drawer-body').scrollTop
        historyFocus = target
      }
      await readArchive(target.dataset.id)
      return
    }
    if (action === 'new') {
      if (state.busy || !canReopen(court.session)) return
      state.opening = true
      state.officials = null
      if (window.NPCAppRender) window.NPCAppRender()
      return
    }
    if (action === 'toggle') {
      if (state.busy || court.session && !(state.opening && canReopen(court.session))) return
      const id = target.dataset.id
      if (id === 'taizi' || !court.roster.some(o => o.id === id)) return
      state.officials = state.officials || (court.defaults || []).slice()
      state.officials = state.officials.includes(id) ? state.officials.filter(x => x !== id) : [...state.officials, id]
      if (helpKind === 'recruit' && help?.matches(':popover-open')) {
        const choice = help.querySelector(`[data-id="${id}"]`)
        choice?.setAttribute('aria-pressed', String(state.officials.includes(id)))
        const status = choice?.querySelector('.court-guest-status')
        if (status) status.textContent = state.officials.includes(id) ? '已召入' : '召入'
      }
      if (window.NPCAppRender) window.NPCAppRender()
      return
    }
    if (action === 'topic') {
      const topic = court.topics[Number(target.dataset.index)] || { title: '', prompt: '' }
      state.title = topic.title
      state.prompt = topic.prompt
      state.fields = {}
      if (window.NPCAppRender) window.NPCAppRender()
      return
    }
    if (action === 'history') {
      if (court) {
        window.NPCOverlay.open(history(court))
        overlayOwner = context()?.sessionId
      }
      return
    }
    if (action === 'fate') {
      const result = await act('fate')
      if (result && result.fate) { state.fate = result.fate; if (window.NPCAppRender) window.NPCAppRender() }
      return
    }
    if (action === 'start') {
      if (!validate(['title', 'prompt'])) return
      if (picked(court).length < 2) { serviceError('至少点选两位官员上殿'); return }
      const result = await act('start', { title: state.title.trim(), prompt: state.prompt.trim(), officials: picked(court), maxRounds: state.rounds })
      if (result) { state.title = ''; state.prompt = ''; state.opening = false }
      if (window.NPCAppRender) window.NPCAppRender()
      return
    }
    const activeSession = court?.session
    const activeExecution = activeSession?.execution?.status || 'idle'
    if (action === 'advance' && activeExecution !== 'idle') return
    if (action === 'advance') { await act('advance', { sessionId: activeSession?.id }); return }
    if (action === 'auto') {
      if (state.cancelling || activeExecution === 'cancelling' || activeExecution === 'interrupted') return
      if (activeExecution === 'running' || state.advancing) await act('cancel', { sessionId: activeSession?.id })
      else await act('auto', { sessionId: activeSession?.id })
      return
    }
    if (action === 'cancel') { await act('cancel', { sessionId: activeSession?.id }); return }
    if (action === 'say') { await sendNote(); return }
    if (action === 'conclude' && activeExecution !== 'idle') return
    if (action === 'conclude') { await act('conclude', { sessionId: activeSession?.id }); return }
    if (action === 'markdown') {
      const result = await act('markdown', target.dataset.id ? { sessionId: target.dataset.id } : {})
      if (typeof result === 'string' && result) {
        try {
          if (typeof api().copyText === 'function') await api().copyText(result)
          else await navigator.clipboard.writeText(result)
          toast('纪要已复制')
        }
        catch { serviceError('复制失败，请检查宿主剪贴板权限') }
      }
      return
    }
  })
  document.addEventListener('input', event => {
    const field = event.target.closest && event.target.closest('[data-court-input]')
    if (!field) return
    const key = field.dataset.courtInput
    if (key === 'title') state.title = field.value
    else if (key === 'prompt') state.prompt = field.value
    else if (key === 'note') {
      state.note = field.value
    }
    if (Object.hasOwn(labels, key)) {
      state.fields[key] = fieldError(key, Boolean(state.fields[key]) && key !== 'prompt')
      field.setAttribute('aria-invalid', String(Boolean(state.fields[key])))
      const count = document.getElementById(`court-${key}-count`)
      if (count) count.textContent = `${state[key].length} 字`
      const error = document.getElementById(`court-${key}-error`)
      if (error) error.textContent = state.fields[key]
    }
  })
  async function sendNote() {
    const session = view()?.session
    if (state.busy || !canAct() || !session || session.phase === 'concluded' || session.execution?.status === 'interrupted' || !state.note.trim()) return
    const draft = state.note
    if (!validate(['note'])) return
    const result = await act('say', { text: draft.trim(), sessionId: session.id })
    if (result && state.note === draft) state.note = ''
    if (window.NPCAppRender) window.NPCAppRender()
  }
  document.addEventListener('keydown', event => {
    if (event.key !== 'Enter' || event.shiftKey || event.isComposing || event.keyCode === 229 || event.repeat) return
    const field = event.target.closest?.('[data-court-input="note"]')
    if (field?.dataset.courtInput !== 'note') return
    event.preventDefault()
    return sendNote()
  })
  document.addEventListener('change', event => {
    const field = event.target.closest && event.target.closest('[data-court-input="rounds"]')
    if (!field) return
    state.rounds = Math.min(4, Math.max(1, Number(field.value) || 2))
  })
  window.NPCCourt = {
    page,
    syncOverlay(active = true) {
      syncWidth(active)
      if (window.NPCOverlay?.panel() && (!active || overlayOwner !== context()?.sessionId)) window.NPCOverlay.close()
      if (help?.matches(':popover-open')) {
        if (!active || helpOwner !== context()?.sessionId) help.hidePopover()
        else positionHelp()
      }
    },
  }
})()
