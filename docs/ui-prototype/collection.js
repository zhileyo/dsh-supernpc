/* Pure collection helpers; callers own ordering, controls and data snapshots. */
(() => {
  const text = value => typeof value === 'string' || typeof value === 'number'
    ? String(value).normalize('NFKC').trim().toLowerCase() : ''
  const rows = items => Array.isArray(items) ? items : []
  const record = item => item !== null && typeof item === 'object'
  const matches = (item, fields, query) => !query || fields.some(field => text(item[field]).includes(query))
  const exact = (value, filter) => !filter || filter === 'all' || text(value) === filter

  // Search each field independently, never join fields into synthetic matches.
  function taskMatches(task, query, projectId = 'all') {
    return record(task) && (Array.isArray(projectId) ? projectId.some(id => text(task.projectId) === text(id)) : exact(task.projectId, text(projectId)))
      && matches(task, ['id', 'title', 'role', 'requirement', 'projectName', 'projectId', 'cwd', 'range'], text(query))
  }

  // ISO dates use UTC whole-day bounds; instants must include a timezone.
  const time = (value, end = false) => {
    if (typeof value !== 'string') return NaN
    const input = value.trim()
    if (!/^\d{4}-\d{2}-\d{2}(?:$|T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$)/.test(input)) return NaN
    const day = input.slice(0, 10)
    const midnight = Date.parse(`${day}T00:00:00Z`)
    if (!Number.isFinite(midnight) || new Date(midnight).toISOString().slice(0, 10) !== day) return NaN
    return input.length === 10 ? midnight + (end ? 86400000 - 1 : 0) : Date.parse(input)
  }
  function auditFilter(items, options = {}) {
    const { query, taskId, actor, kind, from, to, projectId = 'all' } = options ?? {}
    const q = text(query), task = text(taskId), who = text(actor), type = text(kind)
    const start = from == null || from === '' ? -Infinity : time(from)
    const end = to == null || to === '' ? Infinity : time(to, true)
    if (Number.isNaN(start) || Number.isNaN(end) || start > end) return []
    const bounded = start !== -Infinity || end !== Infinity
    return rows(items).filter(item => {
      if (!record(item) || !(Array.isArray(projectId) ? projectId.some(id => text(item.projectId) === text(id)) : exact(item.projectId, text(projectId)))
        || !exact(item.task, task) || !exact(item.actor, who)
        || !exact(item.kind ?? item.action, type)
        || !matches(item, ['id', 'task', 'taskTitle', 'actor', 'kind', 'action', 'detail', 'projectId', 'projectName', 'timestamp', 'at', 'revision'], q)) return false
      const at = bounded ? time(item.timestamp ?? item.at) : 0
      return !bounded || Number.isFinite(at) && at >= start && at <= end
    })
  }

  // Positive integer limit, nonnegative offset; invalid inputs use 50 / 0.
  // nextOffset equals total on the last page. This never sorts or mutates input.
  function page(items, options = {}) {
    const source = rows(items), total = source.length
    const { limit = 50, offset = 0 } = options ?? {}
    const size = Number.isFinite(limit) && Math.floor(limit) > 0 ? Math.floor(limit) : 50
    const start = Math.min(total, Number.isFinite(offset) && offset >= 0 ? Math.floor(offset) : 0)
    const batch = source.slice(start, start + size)
    const nextOffset = start + batch.length
    return { items: batch, total, hasMore: nextOffset < total, nextOffset }
  }

  window.NPCCollection = { taskMatches, auditFilter, page }
})()
