/* 三版原型共用交互与台账结构；保留原版号 02、03、05。 */
(() => {
  const { designs, layouts, shells } = NPCPresentation
  const query = new URLSearchParams(location.search)
  const shell = shells[0]
  const design = designs.find(d => d.id === query.get('design')) || designs[0]
  const layout = layouts.find(l => l.id === query.get('layout')) || layouts.find(l => l.id === ({ paper: 'recommended', celadon: 'recommended', inkstone: 'canvas' })[design.id])
  const esc = value => String(value ?? '').replace(/[&<>"']/g, x => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[x])
  document.body.dataset.design = design.id
  document.body.dataset.layout = layout.id
  document.body.dataset.shell = shell.id
  document.body.dataset.theme = design.theme
  document.title = `${design.n}${layout.n} · ${design.name} / ${layout.name} · 三省六部`
  NPCMock.settings.theme = design.theme
  window.NPCPrototypeStorageKey = `dsh-supernpc-ui-variant-${design.id}-v1`
  let current = { design: design.id, layout: layout.id, theme: design.theme }
  let saved = null
  function apply() {
    document.body.dataset.design = current.design
    document.body.dataset.layout = current.layout
    document.body.dataset.theme = current.theme
    const caption = document.getElementById?.('design-caption')
    if (caption) caption.textContent = `${designs.find(d => d.id === current.design).name} · ${layouts.find(l => l.id === current.layout).name}`
  }
  document.addEventListener('change', event => {
    const field = event.target
    const key = { 'design-choice': 'design', 'layout-choice': 'layout', 'appearance-theme-choice': 'theme' }[field.id]
    if (!key || !saved) return
    current = { ...current, [key]: field.value }
    if (key === 'design') current.theme = designs.find(d => d.id === field.value).theme
    apply()
    const theme = document.getElementById?.('appearance-theme-choice')
    if (theme) theme.value = current.theme
  })
  function saveSettings() {
    const url = new URL(location.href)
    url.searchParams.set('design', current.design)
    url.searchParams.set('layout', current.layout)
    url.searchParams.set('settings', 'appearance')
    saved = { ...current }
    if (current.design !== design.id || current.layout !== layout.id) location.assign(url.href)
  }
  function board(s, h) {
    return NPCPresentation.board(s, h, current)
  }
  function appearance() {
    return NPCPresentation.appearance(current, esc)
  }
  window.NPCVariants = { board, appearance, currentAppearance: () => current,
    beginSettings() { current.theme = window.NPCAPI?.read().settings.theme || current.theme; saved = { ...current } },
    cancelSettings() { if (saved) { current = saved; saved = null; apply() } },
    saveSettings }
})()
