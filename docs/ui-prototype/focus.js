/* 重绘前后只在原阅读区匹配交互身份；不按索引选择另一份证据。 */
(() => {
  function identity(el) {
    const attributes = [...el.attributes].filter(a =>
      a.name === 'id' || a.name === 'name' || a.name === 'href' ||
      a.name === 'type' || a.name === 'aria-label' || a.name.startsWith('data-'))
      .map(a => [a.name, a.value]).sort(([a], [b]) => a.localeCompare(b))
    if (el.tagName === 'SUMMARY') {
      attributes.push(['summary', el.textContent.trim()])
      const heading = el.closest('.document')?.querySelector(':scope > div')
      if (heading) attributes.push(['document', heading.textContent.trim()])
    }
    if (el.tagName === 'BUTTON' && !el.id) attributes.push(['label', el.textContent.trim()])
    const scope = el.closest('[data-focus-scope]')
    if (scope) attributes.push(['scope', scope.dataset.focusScope])
    if (!attributes.length) return null
    return JSON.stringify([el.tagName, attributes])
  }
  function capture(root) {
    const el = document.activeElement
    if (!root?.contains(el)) return null
    const text = el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement &&
      ['text', 'search', 'url', 'tel', 'password', 'email', 'number'].includes(el.type)
    return {
      el, key: identity(el), value: text ? el.value : undefined,
      start: el.selectionStart, end: el.selectionEnd, direction: el.selectionDirection,
      top: el.scrollTop, left: el.scrollLeft,
    }
  }
  function restore(snapshot, root, fallback = root) {
    if (!snapshot) return
    let target = root.contains(snapshot.el) ? snapshot.el : null
    if (!target && snapshot.key) {
      const matches = [...root.querySelectorAll('button,input,textarea,select,a[href],summary,[tabindex]')]
        .filter(el => identity(el) === snapshot.key && !el.disabled && el.getClientRects().length)
      if (matches.length === 1) target = matches[0]
    }
    if (!target || target.disabled || !target.getClientRects().length) {
      fallback?.focus({ preventScroll: true })
      return
    }
    if (snapshot.value !== undefined) target.value = snapshot.value
    target.focus({ preventScroll: true })
    if (typeof snapshot.start === 'number' && typeof snapshot.end === 'number') {
      target.setSelectionRange(snapshot.start, snapshot.end, snapshot.direction)
    }
    target.scrollTop = snapshot.top
    target.scrollLeft = snapshot.left
  }
  window.NPCFocus = { capture, restore, identity }
})()
