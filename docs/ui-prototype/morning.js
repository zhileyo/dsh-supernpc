/* 天下要闻：宿主采集、界面只读缓存；分类与源健康如实呈现，不替源站改写标题。 */
(function () {
  const { esc, icon } = window.NPCShared
  const age = value => {
    const at = Date.parse(value)
    if (!Number.isFinite(at)) return ''
    const minutes = Math.max(0, Math.round((Date.now() - at) / 60000))
    if (minutes < 60) return `${Math.max(1, minutes)} 分钟前`
    const hours = Math.round(minutes / 60)
    return hours < 24 ? `${hours} 小时前` : `${Math.round(hours / 24)} 天前`
  }
  const state = { filter: 'all', busy: false, error: '' }
  let displayTimer = 0
  let readError = ''
  let active = false
  let entryEpoch = 0
  const valid = morning => morning && Array.isArray(morning.items)
  // 菜单进入触发一次，重绘/筛选不触发；离页使尚未执行的微任务失效。
  function syncRoute(next) {
    if (active === next) return
    active = next
    const epoch = ++entryEpoch
    if (!active) { stopDisplay(); return }
    state.filter = 'all'
    queueMicrotask(() => {
      if (active && epoch === entryEpoch) void refresh()
    })
  }

  const api = () => window.NPCAPI
  const canAct = () => typeof api()?.morning === 'function'
  function context() {
    try { return api()?.read?.()?.courtContext }
    catch { return null }
  }
  function scopeText() {
    const value = context()
    if (!value) return ''
    return `<p class="small">作用范围（只读）：项目 ${esc(value.projectName || '未提供')} · 会话 ${esc(value.sessionId || '未打开')} · 目录 <span class="mono">${esc(value.cwd || '未提供')}</span>；御览与采集沿用宿主会话权限。</p>`
  }
  function guidance() {
    if (!canAct() || typeof api()?.read !== 'function') return '朝报尚未送达，请确认插件已加载后再入御览。'
    if (/无会话|没有.*会话|会话.*(?:未打开|不存在)/.test(readError) || context()?.sessionId === '') {
      return '请先在宿主择定工作区并打开会话，再入御览。'
    }
    return '朝报尚未送达，可稍后再入御览。若仍未送达，请确认当前会话权限。'
  }
  function stopDisplay() {
    clearTimeout(displayTimer)
    displayTimer = 0
  }
  function onPage() {
    return !document.hidden && document.visibilityState !== 'hidden'
      && typeof location !== 'undefined' && location.hash === '#morning'
  }
  // 只更新新闻年龄文本，不重绘或请求；隐藏/离页停止。
  function startDisplay(morning) {
    stopDisplay()
    if (!onPage() || !morning?.items?.length) return
    displayTimer = setTimeout(updateDisplay, 60000)
  }
  function updateDisplay() {
    stopDisplay()
    if (!onPage()) return
    const morning = view()
    if (!morning) return
    for (const entry of document.querySelectorAll('[data-morning-age]')) {
      entry.textContent = age(entry.dataset.morningAge)
    }
    startDisplay(morning)
  }
  document.addEventListener('visibilitychange', updateDisplay)
  window.addEventListener('hashchange', updateDisplay)
  function view() {
    try {
      const morning = api() && typeof api().read === 'function' ? api().read()?.morning : null
      return valid(morning) ? morning : null
    } catch (error) {
      readError = error instanceof Error ? error.message : String(error)
      return null
    }
  }
  async function refresh() {
    if (state.busy) return
    state.busy = true
    state.error = ''
    readError = ''
    if (window.NPCAppRender) window.NPCAppRender()
    try {
      if (!api() || typeof api().morning !== 'function' || typeof api().read !== 'function') {
        throw new Error('宿主朝报采集能力未就绪，请打开当前会话并确认插件已加载')
      }
      const result = await api().morning('refresh')
      if (!valid(result?.morning) || !view()) throw new Error(readError || '朝报缓存或台账快照缺失，未能确认采集结果')
      if (result.morning.status === 'failed') state.error = '本次未得新报'
    } catch (e) {
      state.error = e instanceof Error ? e.message : String(e)
      readError = state.error
    } finally {
      state.busy = false
      if (window.NPCAppRender) window.NPCAppRender()
    }
  }
  function pills(morning) {
    const cats = morning.cats || []
    const total = morning.stats ? morning.stats.total : 0
    const one = (id, label) => `<button type="button" class="button ghost morning-pill${state.filter === id ? ' on' : ''}" data-morning="filter" data-id="${esc(id)}" aria-pressed="${state.filter === id}">${label}</button>`
    return `<div class="segmented morning-pills" role="group" aria-label="按类筛选">
      ${one('all', `全部 ${total}`)}
      ${cats.map(cat => one(cat.id, `${esc(cat.name)} ${(morning.stats && morning.stats.byCat && morning.stats.byCat[cat.id]) || 0}`)).join('')}
    </div>`
  }
  function item(entry, morning) {
    const cat = (morning.cats || []).find(c => c.id === entry.cat)
    const title = /^https?:\/\//i.test(entry.link || '')
      ? `<a class="morning-title" href="${esc(entry.link)}" target="_blank" rel="noreferrer noopener">${esc(entry.title)}</a>`
      : `<span class="morning-title">${esc(entry.title)}</span>`
    return `<article class="morning-item">
      <div class="morning-body">
        ${title}
        ${entry.summary ? `<p class="small">${esc(entry.summary)}</p>` : ''}
        <div class="morning-meta"><span class="tiny">${esc(cat ? cat.name : entry.cat)}</span>
          <span class="tiny">${icon('news')} ${esc(entry.source)}</span>
          <span class="tiny" data-morning-age="${esc(entry.publishedAt || entry.fetchedAt || '')}">${esc(age(entry.publishedAt || entry.fetchedAt))}</span></div>
      </div>
    </article>`
  }
  function sourceSettings() {
    const morning = view()
    const rows = (morning?.sources || []).map(source => `<tr>
      <td><strong>${esc(source.name)}</strong><span class="morning-source-url mono tiny">${esc(source.url || '地址未提供')}</span></td><td class="tiny">${esc((morning.cats || []).find(cat => cat.id === source.cat)?.name || source.cat)}</td>
      <td><span class="status-label status-${source.ok ? 'success' : 'danger'}">${source.ok ? '可用' : '失败'}</span></td>
      <td class="mono tiny">${source.count ?? 0}</td><td class="mono tiny">${source.ms ?? 0}ms</td>
      <td class="small">${esc(source.error || source.format || '—')}</td>
    </tr>`).join('')
    const legacy = (morning?.legacy || []).filter(source => !source.ok)
    const old = legacy.length ? `<p class="small">已下线或不可达的旧源：${esc(legacy.map(s => s.name).join('、'))}</p>` : ''
    return `<section class="panel morning-health" id="morning-sources">
      <div class="panel-head"><div><h2>朝报源</h2><p class="small">当前来源与最近采集记录</p></div><a class="button ghost" href="#morning">御览朝报</a></div>
      <div class="morning-source-help"><p class="small">当前采用内置固定源；此处只读展示，暂不支持编辑地址或增删来源。进入天下要闻时自动采集公开 RSS/Atom，无定时采集。</p>
      <p class="small">${morning?.sources?.length ? `${morning.sources.filter(s => s.ok).length}/${morning.sources.length} 源可用 · 最近尝试：${esc(morning.lastAttemptAt || morning.generatedAt || '时间未提供')}` : '尚无来源采集记录，进入天下要闻即可采集朝报。'}</p>
      ${morning?.generatedAt ? `<p class="small">最近留报：${esc(morning.generatedAt)}${Date.now() - Date.parse(morning.generatedAt) > 2 * 60 * 60 * 1000 ? ' · 已陈旧' : ''}</p>` : ''}</div>
      <div class="table-wrap"><table class="morning-table"><thead><tr><th>来源</th><th>分类</th><th>状态</th><th>条数</th><th>耗时</th><th>备注</th></tr></thead>
        <tbody>${rows || '<tr><td colspan="6" class="small">尚未采集。</td></tr>'}</tbody></table></div>
      ${old}
    </section>`
  }
  function page() {
    const morning = view()
    startDisplay(morning)
    if (!morning) {
      return `<div class="menu-page morning-page"><section class="page-intro reveal">
        <h1 class="big-serif">朝报御览</h1>
        <p class="small morning-caption">汇天下见闻，摘时事要旨，呈御前一览。</p>
      </section><div class="morning-empty" role="status"><p>${state.busy ? '朝报正在呈送，请稍候。' : guidance()}</p></div>
        ${scopeText()}
      </div>`
    }
    const list = state.filter === 'all'
      ? morning.items
      : morning.items.filter(entry => entry.cat === state.filter)
    return `<div class="menu-page morning-page">
      <section class="page-intro reveal">
        <h1 class="big-serif">朝报御览</h1>
        <p class="small morning-caption">汇天下见闻，摘时事要旨，呈御前一览。</p>
      </section>
      ${pills(morning)}
      ${morning.items.length ? state.busy ? '<p class="small morning-notice" role="status">朝报正在呈送，请稍候。</p>' : state.error || morning.status === 'failed' ? '<p class="small morning-notice" role="status">本次未得新报，暂呈旧报。</p>' : '' : ''}
      <div class="morning-list" aria-busy="${state.busy}">
        ${list.length ? list.map(entry => item(entry, morning)).join('') : `<p class="inline-empty">${state.busy ? '朝报正在呈送，请稍候。' : morning.empty || !morning.items.length ? '朝报尚未送达，可稍后再入御览。' : '此类暂无奏报。'}</p>`}
      </div>
      <footer class="morning-foot">${scopeText()}</footer>
    </div>`
  }

  document.addEventListener('click', event => {
    const target = event.target.closest && event.target.closest('[data-morning]')
    if (!target) return
    if (target.disabled) return
    const action = target.dataset.morning
    if (action === 'filter') {
      state.filter = target.dataset.id || 'all'
      if (window.NPCAppRender) window.NPCAppRender()
      return
    }
  })
  window.NPCMorning = { page, sourceSettings, syncRoute }
})()
