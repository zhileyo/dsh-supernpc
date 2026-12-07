/* 两种看板共用待裁优先、同类新到旧；缺日期排末，编号仅用于并列。 */
(() => {
  const rank = t => t.status === 'stopped' || t.status === 'queued' && t.stop ? 0
    : t.status === 'running' ? 1 : t.status === 'queued' ? 2 : 3
  const created = t => {
    const value = t.createdAt ?? t.at
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(value)) return -Infinity
    const time = Date.parse(value)
    return Number.isFinite(time) ? time : -Infinity
  }
  function compare(a, b) {
    const priority = rank(a) - rank(b)
    if (priority) return priority
    const at = created(a), bt = created(b)
    if (at !== bt) return at > bt ? -1 : 1
    return String(a.id).localeCompare(String(b.id))
  }
  window.NPCTaskOrder = { compare }
})()
