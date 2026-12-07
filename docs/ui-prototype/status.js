/* 原型显示口径；不修改宿主枚举、原始公文或历史记录。 */
(() => {
  const entry = (label, tone, icon) => Object.freeze({ label, tone, icon })
  const catalog = Object.freeze({
    task: Object.freeze({
      queued: entry('待奉行', 'muted', 'clock'),
      running: entry('奉旨办理', 'running', 'play'),
      stopped: entry('已停办', 'danger', 'pause'),
      delivered: entry('已交旨', 'success', 'check'),
      canceled: entry('已撤旨', 'muted', 'x')
    }),
    node: Object.freeze({
      pending: entry('待奉行', 'muted', 'clock'),
      running: entry('奉旨办理', 'running', 'play'),
      done: entry('已办结', 'success', 'check'),
      blocked: entry('办理受阻', 'danger', 'alert'),
      rejected: entry('已封驳', 'danger', 'alert')
    }),
    acceptance: Object.freeze({
      todo: entry('待核验', 'muted', 'clock'),
      pass: entry('已通过', 'success', 'check'),
      fail: entry('未通过', 'danger', 'alert')
    }),
    verification: Object.freeze({
      todo: entry('待核验', 'muted', 'clock'),
      pass: entry('已通过', 'success', 'check'),
      fail: entry('未通过', 'danger', 'alert')
    })
  })
  const unknown = entry('状态未识别', 'muted', 'alert')
  const get = (group, value) => Object.hasOwn(catalog[group] || {}, value) ? catalog[group][value] : unknown
  function node(task, round, item) {
    const original = get('node', item.state)
    const located = ['stopped', 'queued'].includes(task.status) && !!task.stop &&
      round === task.rounds.at(-1) && item.id === task.stop.node
    // 定位只作用于本轮停点；已办结和已封驳是结果，不能被停办覆盖。
    const display = located && ['pending', 'running', 'blocked'].includes(item.state) ? get('task', 'stopped') : original
    const carried = item.carriedFrom && item.state === 'done' ? ` · 沿用第 ${item.carriedFrom.round} 轮` : ''
    return { ...display, label: display.label + carried, located, original: original.label, description: `${display.label}${carried}${located ? `，停办位置，原节点状态：${original.label}` : ''}` }
  }
  window.NPCStatus = Object.freeze({ catalog, get, node })
})()
