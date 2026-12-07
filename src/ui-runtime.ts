// 原型渲染器的数据适配层。此文件不包含示例任务或模拟执行器。
export {}
import { officialRoles } from './role-config.ts'
const w = window as any
const channel = '__NPC_CHANNEL__'
const pending = new Map<string, { resolve(value: any): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }>()
let data: any = { tasks: [], audit: [], projects: [], storageWarning: '', settings: { cwd: '', theme: 'light' } }
let appearance = { design: 'paper', layout: 'recommended', theme: 'light' }
let appearanceSaving = false
let savedAppearance: typeof appearance | undefined
let inflight: Promise<void> | undefined
let disposed = false
let initialized = false
let courtEpoch = 0
let sourceEpoch = 0
function acceptCourt(court: any, epoch: number, source?: string): boolean {
  if (!court || epoch !== courtEpoch || source && court.sourceSessionId && court.sourceSessionId !== source) return false
  const current = data.court
  if (current?.sourceSessionId === court.sourceSessionId
    && Number.isSafeInteger(current?.revision) && Number.isSafeInteger(court.revision)
    && court.revision < current.revision) return false
  if (JSON.stringify(current) === JSON.stringify(court)) return false
  data.court = court
  return true
}
const details = new Map<string, any>()
const detailJobs = new Map<string, Promise<any>>()
const auditJobs = new Map<string, Promise<any>>()
const summaryIdentity = (value: any) => JSON.stringify({
  tasks: (value.tasks ?? []).map((t: any) => [t.id, t.revision, t.projectId, t.projectName]),
  hasMore: value.hasMore, projects: value.projects, defaultProjectId: value.defaultProjectId, storageWarning: value.storageWarning,
})
function call(action: string, payload: any = {}): Promise<any> {
  const id = crypto.randomUUID()
  return new Promise((resolve, reject) => {
    const timeout = action === 'knowledge' && payload.action === 'review' ? 180000
      : action === 'court' || action === 'export-audit' || (action === 'morning' && payload.action === 'refresh') ? 60000 : 20000
    const timer = setTimeout(() => { pending.delete(id); reject(new Error('宿主响应超时，请稍后重试')) }, timeout)
    pending.set(id, { resolve, reject, timer })
    parent.postMessage({ channel, id, action, payload }, '*')
  })
}
window.addEventListener('message', event => {
  if (event.source !== parent || event.data?.channel !== channel) return
  if (event.data.type === 'court-source') {
    const sid = event.data.value?.sessionId
    if (typeof sid !== 'string' || !sid) return
    sourceEpoch++
    courtEpoch++
    data.court = null
    data.courtContext = { sessionId: sid, projectName: '', cwd: '' }
    void loadContext()
    notify()
    return
  }
  if (event.data.type === 'frame-insets') {
    const value = event.data.value
    if (!value || ![value.leading, value.top].every(n => typeof n === 'number' && Number.isFinite(n) && n >= 0)) return
    document.documentElement.style.setProperty('--npc-frame-leading-clearance', `${value.leading}px`)
    document.documentElement.style.setProperty('--npc-frame-top-clearance', `${value.top}px`)
    document.documentElement.dataset.frameLeading = value.leading > 0 ? 'true' : 'false'
    return
  }
  const request = pending.get(event.data.id)
  if (!request) return
  clearTimeout(request.timer)
  pending.delete(event.data.id)
  if (event.data.error) request.reject(new Error(event.data.error))
  else request.resolve(event.data.value)
})
const notify = () => window.dispatchEvent(new Event('npc-data'))
const designs: { id: string; name: string; theme: string }[] = w.NPCPresentation.designs
const layouts: { id: string; name: string }[] = w.NPCPresentation.layouts
function applyAppearance(next: any) {
  appearance = {
    design: designs.some(d => d.id === next?.design) ? next.design : 'paper',
    layout: layouts.some(l => l.id === next?.layout) ? next.layout : 'recommended',
    theme: next?.theme === 'dark' ? 'dark' : 'light',
  }
  document.body.dataset.design = appearance.design
  document.body.dataset.layout = appearance.layout
  document.body.dataset.shell = 'local'
  document.body.dataset.theme = appearance.theme
  data.settings.theme = appearance.theme
  for (const [id, value] of [['design-choice', appearance.design], ['layout-choice', appearance.layout], ['appearance-theme-choice', appearance.theme]]) {
    const field = document.getElementById(id) as HTMLSelectElement | null
    if (field) field.value = value
  }
  const caption = document.getElementById('design-caption')
  if (caption) caption.textContent = `${designs.find(d => d.id === appearance.design)!.name} · ${layouts.find(l => l.id === appearance.layout)!.name}`
}
function appearanceControls(esc: (text: any) => string) {
  return w.NPCPresentation.appearance({ ...appearance, saving: appearanceSaving }, esc)
}
function mergeSummaries(result: any) {
  const visible = new Set(result.tasks.map((t: any) => t.id))
  for (const id of details.keys()) if (!visible.has(id)) details.delete(id)
  data = { ...data, ...result, tasks: result.tasks.map((summary: any) => {
    const detail = details.get(summary.id)
    if (detail && detail.revision === summary.revision) return Object.assign(detail, summary)
    details.delete(summary.id)
    return { ...summary, summaryOnly: true }
  }) }
  data.audit = data.tasks.flatMap((t: any) => t.audit ?? []).sort((a: any, b: any) => b.timestamp.localeCompare(a.timestamp))
}
async function refresh(force = false, action = 'changes') {
  if (disposed) return
  if (inflight) { await inflight; if (!force) return }
  const job = (async () => {
    try {
      const result = await call(initialized ? action : 'summaries')
      if (!result) throw new Error('宿主未返回台账数据')
      const changed = !initialized || summaryIdentity(data) !== summaryIdentity(result)
      mergeSummaries(result)
      initialized = true
      if (changed) notify()
      if (location.hash === '#court' && data.court) {
        const epoch = courtEpoch
        const source = data.court.sourceSessionId ?? data.courtContext?.sessionId
        const court = await call('court', { action: 'view', payload: {}, sourceSessionId: source })
        if (acceptCourt(court?.court, epoch, source)) notify()
      }
    } catch (error) {
      data.storageWarning = (error as Error).message
      notify()
    }
  })()
  inflight = job
  try { await job } finally { if (inflight === job) inflight = undefined; schedule() }
}
async function loadContext() {
  const epoch = courtEpoch
  const source = sourceEpoch
  try {
    const result = await call('context')
    if (source !== sourceEpoch) return
    const previous = data.court
    data = { ...data, ...result, court: previous, settings: { ...result.settings, theme: appearance.theme }, contextWarning: '' }
    acceptCourt(result.court, epoch, result.courtContext?.sessionId)
  } catch (error) {
    if (source !== sourceEpoch) return
    data.contextWarning = (error as Error).message
  }
  notify()
}
function loadDetail(id: string, force = false): Promise<any> {
  if (detailJobs.has(id)) return detailJobs.get(id)!
  if (!force && details.has(id)) return Promise.resolve(details.get(id))
  const task = data.tasks.find((t: any) => t.id === id)
  if (task) { task.detailLoading = true; task.detailError = '' }
  const job = (async () => {
    try {
      const result = await call('detail', { id })
      if (!result?.rounds?.length || result.id !== id) throw new Error('宿主未返回完整奏卷')
      const current = data.tasks.find((t: any) => t.id === id)
      if (current && typeof current.revision === 'number' && result.revision < current.revision) {
        throw new Error('奏卷版本已变化，请重试读取')
      }
      details.set(id, { ...result, summaryOnly: false })
      const index = data.tasks.findIndex((t: any) => t.id === id)
      if (index < 0) data.tasks.push(details.get(id))
      else data.tasks[index] = details.get(id)
      data.audit = data.tasks.flatMap((t: any) => t.audit ?? [])
      return details.get(id)
    } catch (error) {
      const current = data.tasks.find((t: any) => t.id === id)
      if (current) { current.detailError = (error as Error).message; current.detailLoading = false }
      throw error
    } finally { detailJobs.delete(id); notify() }
  })()
  detailJobs.set(id, job)
  return job
}
function loadAudit(id: string): Promise<any> {
  if (auditJobs.has(id)) return auditJobs.get(id)!
  const job = (async () => {
    const t = await loadDetail(id, Boolean(details.get(id)?.auditCursorInvalid))
    if (!t.auditPage?.hasMore) return t
    t.auditLoading = true
    t.auditError = ''
    notify()
    try {
      const page = await call('audit', { id, cursor: t.auditPage.nextCursor })
      // 详情换版期间返回的旧审计页不能覆盖新奏卷。
      if (details.get(id) !== t) return
      if (!Array.isArray(page?.items) || page.hasMore && (typeof page.nextCursor !== 'string'
        || !page.nextCursor || page.nextCursor === t.auditPage.nextCursor)) {
        throw new Error('审计游标未前进，请重新查阅奏卷')
      }
      const events = new Map((t.raw.events ?? []).map((e: any) => [e.id, e]))
      page.items.forEach((e: any) => {
        if (e.taskId !== id) throw new Error('起居记录归属不符')
        events.set(e.id, e)
      })
      t.raw.events = [...events.values()]
      const audit = new Map((t.audit ?? []).map((e: any) => [e.id, e]))
      page.items.forEach((e: any) => audit.set(e.id, {
        id: e.id, task: id, timestamp: e.at, at: e.at, actor: '系统',
        action: t.auditEventNames?.[e.kind] ?? e.kind, detail: e.detail, revision: e.revision,
      }))
      t.audit = [...audit.values()].sort((a: any, b: any) => b.timestamp.localeCompare(a.timestamp))
      t.auditPage = { hasMore: page.hasMore, nextCursor: page.nextCursor }
      data.audit = data.tasks.flatMap((task: any) => task.audit ?? [])
      return t
    } catch (error) {
      t.auditError = (error as Error).message
      t.auditCursorInvalid = /游标/.test(t.auditError)
      throw error
    }
    finally { t.auditLoading = false; notify() }
  })().finally(() => auditJobs.delete(id))
  auditJobs.set(id, job)
  return job
}
const roles = officialRoles
const availableRoles = roles.map(r => r.id)
function resumeBlocked(t: any): string {
  return t.resumeBlocked || ''
}
const governanceLabels: Record<string, string> = {
  reconcile: '核对执行', criteria: '修订验收', budget: '扩容预算', revise: '封驳裁定', notify: '重送交旨通知',
}
function metricsPanel(esc: (text: any) => string) {
  const rate = (v: any) => v?.value === null || v?.value === undefined ? '无样本' : `${(v.value * 100).toFixed(1)}%（${v.numerator}/${v.denominator}）`
  return `<section class="panel"><div class="panel-head"><h2>办旨成效</h2></div><div class="form-body"><p>按所属会话与受理时间查询完整台账；归档不改分母，模拟与待核单列。自动交旨率仅统计对话结案，撤旨纳入分母，停办单列。</p><label for="metrics-from">受理起始（含）</label><input id="metrics-from" type="datetime-local"><label for="metrics-to">受理截止（不含）</label><input id="metrics-to" type="datetime-local"><button type="button" class="button secondary" data-action="metrics-query">查阅成效</button><div id="metrics-result" aria-live="polite">${data.metricsError ? `<p role="alert">${esc(data.metricsError)}</p>` : data.metrics ? data.metrics.map((m: any) => `<article><h3>会话 ${esc(m.sessionId)}</h3><p>受理 ${esc(m.counts.received)} · 真实 ${esc(m.counts.real)} · 模拟 ${esc(m.counts.simulation)} · 待核 ${esc(m.counts.unverified)}<br>已交旨 ${esc(m.counts.delivered)} · 停办 ${esc(m.counts.stopped)} · 撤旨 ${esc(m.counts.canceled)}</p><p>对话自动交旨 ${esc(rate(m.rates.automaticDelivery))}<br>施工质量封驳 ${esc(rate(m.rates.qualityRejection))}<br>每真实旨意干预 ${m.rates.interventionsPerTask.value === null ? '无样本' : esc(m.rates.interventionsPerTask.value.toFixed(2))} 次</p></article>`).join('') || '<p>暂无可访问会话。</p>' : '<p>尚未查询。</p>'}</div></div></section>`
}
document.addEventListener('click', async event => {
  const button = (event.target as HTMLElement)?.closest('[data-action="metrics-query"]') as HTMLButtonElement | null
  if (!button || button.disabled) return
  button.disabled = true
  try {
    const options: Record<string, string> = {}
    for (const key of ['from', 'to']) {
      const value = (document.getElementById(`metrics-${key}`) as HTMLInputElement).value
      if (value) options[key] = new Date(value).toISOString()
    }
    data.metrics = await call('metrics', options)
    data.metricsError = ''
  } catch (error) { data.metricsError = (error as Error).message }
  finally {
    button.disabled = false
    const result = document.getElementById('metrics-result')
    if (result) {
      const wrapper = document.createElement('div')
      const esc = (s: any) => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)
      wrapper.innerHTML = metricsPanel(esc)
      result.innerHTML = wrapper.querySelector('#metrics-result')!.innerHTML
    }
  }
})
function governancePayload(t: any, action: string, json = '', reason = '') {
  if (!governanceLabels[action] || !/^[0-9a-f-]{36}$/i.test(t.id)) throw new Error('旨意或裁定入口无效')
  if (action === 'reconcile' || action === 'notify') return {}
  let value: any
  try { value = JSON.parse(json) } catch { throw new Error('条陈不是有效 JSON，请核对括号与引号') }
  const decisionReason = reason.trim() || (typeof value?.reason === 'string' ? value.reason.trim() : '')
  if (!decisionReason) throw new Error('请写明裁定理由')
  if (action === 'criteria') {
    const criteria = Array.isArray(value) ? value : value?.criteria
    if (!Array.isArray(criteria) || !criteria.length || criteria.some(c => typeof c?.id !== 'string' || !c.id.trim()
      || typeof c.text !== 'string' || !c.text.trim()) || new Set(criteria.map(c => c.id)).size !== criteria.length) {
      throw new Error('验收须为非空条陈数组，每条有唯一 id 和 text')
    }
    return { criteria, reason: decisionReason }
  } else if (action === 'budget') {
    if (!value || !Number.isSafeInteger(value.maxCalls) || !Number.isSafeInteger(value.maxSteps)
      || value.maxCalls <= 0 || value.maxSteps <= 0) throw new Error('预算须为正整数累计额度')
    return { maxCalls: value.maxCalls, maxSteps: value.maxSteps, reason: decisionReason }
  }
  if (!value?.plan || Array.isArray(value.plan) || typeof value.plan !== 'object'
    || !Array.isArray(value.evidence) || !value.evidence.length
    || value.evidence.some((e: any) => !e || typeof e.fingerprint !== 'string' || !e.fingerprint.trim()
      || typeof e.bodyHash !== 'string' || !e.bodyHash.trim()
      || typeof e.resolution !== 'string' || !e.resolution.trim())) {
    throw new Error('裁变须提供 plan，并逐项填写负证据 fingerprint、bodyHash 和解决依据 resolution')
  }
  return { ...value, reason: decisionReason }
}
function governanceCommand(t: any, action: string, json = '', reason = '') {
  const payload = governancePayload(t, action, json, reason)
  return `/npc-board ${action} ${t.id}${Object.keys(payload).length ? ` ${JSON.stringify(payload)}` : ''}`
}
w.NPCMock = {
  roles,
  contextFor(t: any, round: any) {
    return { source: 'current', requirement: t.requirement, goal: round.goal,
      cwd: t.cwd, range: t.range, acceptance: t.acceptance, orders: [], dependencies: [], rejections: [], stop: t.stop }
  },
}
w.NPCRecords = {
  // 只展示后端已裁决的证据投影，界面不增删条陈或改写状态。
  resolveEvidence(t: any, a: any) {
    const ref = a.evidenceRef
    if (!ref || ref.state !== a.state || ref.round !== t.rounds.at(-1).n) return null
    const round = t.rounds.find((r: any) => r.n === ref.round)
    const node = round?.nodes.find((n: any) => n.id === ref.node)
    const attempt = node?.attempts.find((x: any) => x.id === ref.attempt)
    return attempt && node.latestAttempt === ref.attempt && node.version === ref.version ? { round, node, attempt, ref } : null
  },
}
w.NPCAPI = {
  async roleConfig(roleId: string, sessionId?: string) { return call('role-config', { roleId, sessionId }) },
  async saveRoleConfig(payload: any) {
    const result = await call('save-role-config', payload)
    await loadContext()
    if (result?.config && Array.isArray(data.roles)) {
      data.roles = data.roles.map((r: any) => r.id === result.config.id ? result.config : r)
      notify()
    }
    return result
  },
  copyText: (text: string) => call('copy-text', { text }),
  read: () => data,
  refresh: () => refresh(true),
  retryBoard: async () => { await refresh(true, 'summaries'); await loadContext() },
  moreTasks: () => refresh(true, 'more-tasks'),
  detail: loadDetail,
  audit: loadAudit,
  context: loadContext,
  async snapshot() {
    void call('frame-insets').catch(() => {})
    // 外观偏好读不到不应阻塞台账读取；失败时按默认外观继续。
    try { applyAppearance(await call('appearance')) } catch { applyAppearance(undefined) }
    await refresh(true)
    await loadContext()
    return data
  },
  async createTask(input: any) {
    if (!input.requirement?.trim()) throw new Error('请填写旨意')
    if (!availableRoles.includes(input.role)) throw new Error('承旨官无效')
    if (!data.projects.some((p: any) => p.id === input.projectId)) throw new Error('请选择可用项目')
    const requestedGrade = input.requestedGrade === '' ? undefined : input.requestedGrade
    if (requestedGrade !== undefined && !['S0', 'S1', 'M', 'L', 'XL'].includes(requestedGrade)) throw new Error('下旨品级无效')
    const id = await call('create', { text: input.requirement, role: input.role, projectId: input.projectId, requestedGrade })
    await refresh(true)
    let task
    try { task = await loadDetail(id, true) } catch {}
    // 编号已返回即完成受理；查账失败不能变回可再次颁旨的表单。
    return task ?? { id, receiptPending: true, warning: data.storageWarning || '尚未读到此旨意，请重试查账' }
  },
  async lookupTask(id: string) {
    try { return await loadDetail(id, true) }
    catch (error) { return { id, receiptPending: true, warning: (error as Error).message } }
  },
  async taskAction(id: string, action: string, options: any = {}) {
    if (!['stop', 'resume', 'cancel', 'archive', 'observed', ...Object.keys(governanceLabels)].includes(action)) throw new Error('此操作尚未实现')
    await call('task-action', { id, action, options })
    await refresh(true)
    return loadDetail(id, true)
  },
  async knowledge(taskId: string, action: string, options: any = {}, candidateId?: string) {
    if (!['list', 'search', 'propose', 'get', 'review', 'approve'].includes(action)) throw new Error('经验操作无效')
    return call('knowledge', { taskId, action, options, ...(candidateId ? { candidateId } : {}) })
  },
  async updateSettings(value: any) {
    if (Object.keys(value).some(k => k !== 'theme')) throw new Error('宿主配置须在宿主中修改')
    const next = { ...appearance, theme: value.theme }
    await call('save-appearance', next)
    applyAppearance(next)
    notify()
    return data.settings
  },
  async court(action: string, payload: any = {}) {
    if (!['view', 'start', 'advance', 'auto', 'cancel', 'say', 'conclude', 'markdown', 'fate'].includes(action)) throw new Error('朝议操作无效')
    const source = data.court?.sourceSessionId ?? data.courtContext?.sessionId
    const epoch = ['view', 'markdown', 'fate'].includes(action) ? courtEpoch : ++courtEpoch
    const result = await call('court', { action, payload, sourceSessionId: source })
    if (acceptCourt(result?.court, epoch, source)) { notify(); schedule() }
    return result
  },
  async morning(action: string = 'view') {
    if (!['view', 'refresh'].includes(action)) throw new Error('朝报操作无效')
    const result = await call('morning', { action })
    if (result?.morning) { data.morning = result.morning; notify() }
    return result
  },
  run() { /* 自动调度由后端执行；界面不驱动节点。 */ },
  exportTask: (id: string) => call('export-task', { id }),
  exportAudit: () => call('export-audit'),
}
w.NPCVariants = {
  board(s: any, h: any) {
    return w.NPCPresentation.board(s, h, appearance)
  },
}
w.NPCUI = {
  context: 'harness',
  governanceCommand,
  governancePayload,
  governanceActions(t: any, esc: (text: any) => string) {
    if (['delivered', 'canceled'].includes(t.status)) return ''
    const hints: Record<string, string> = {
      revise: '调整当前方案并提交封驳解决依据',
    }
    const actions = t.status === 'stopped' && t.stop?.kind === 'breaker' && t.rejectionDecisionAvailable ? ['revise'] : []
    return actions.map(action =>
      `<button type="button" class="button ghost" data-action="governance" data-kind="${action}" data-id="${esc(t.id)}" title="${esc(hints[action])}">${governanceLabels[action]}</button>`).join('')
  },
  governanceForm(t: any, action: string, esc: (text: any) => string) {
    if (!governanceLabels[action]) throw new Error('裁定入口无效；品级仅下旨时可自定义')
    const initial = action === 'criteria' ? t.raw?.task?.plan?.criteria
      : action === 'budget' ? { maxCalls: (t.budget?.maxCalls ?? 16) + 8, maxSteps: (t.budget?.maxSteps ?? 80) + 40 }
      : { plan: t.raw?.task?.plan ?? {}, reason: '', evidence: (t.revisionNegatives ?? t.raw?.task?.negative ?? [])
        .map((e: any) => ({ fingerprint: e.fingerprint ?? '', bodyHash: e.bodyHash ?? '', resolution: '',
          ...(t.raw?.task?.plan?.proposal ? { proposalChange: {
            rootCause: e.rootCause ?? '', previous: t.raw.task.plan.proposal.changes, next: '',
          } } : {}),
        })) }
    const needsPayload = !['reconcile', 'notify'].includes(action)
    return `<form id="governance-form" data-id="${esc(t.id)}" data-kind="${esc(action)}"><div class="form-body"><h3>${esc(governanceLabels[action])}</h3><p>直接呈交旨意所属会话，由宿主据实裁定。</p>${needsPayload ? `<label for="governance-json">${action === 'criteria' ? '验收条陈数组' : action === 'budget' ? '累计调用与步骤额度' : action === 'grade' ? '新定品级' : '新诏令与负证据解决依据'}（JSON）</label><textarea id="governance-json" name="json" rows="10" required>${esc(JSON.stringify(initial ?? {}, null, 2))}</textarea><label for="governance-reason">裁定理由（也可填在 JSON 的 reason 中）</label><textarea id="governance-reason" name="reason" rows="3"></textarea>${action === 'revise' ? '<p class="field-help">原方案与负证据身份已带入，请核对当前证据，实质调整方案，逐项填写 resolution；替代建议不等于已解决依据。</p>' : action === 'grade' ? '<p class="field-help">仅可升级，保留预算、封驳与成果；续办按新品级重新核验。</p>' : ''}` : `<p>${action === 'notify' ? '重送已有交旨回奏，不重新施工；是否送达以持久回执为准。' : '只核对当前精确执行及原补偿合同。对账返回不等于已经准予续办。'}</p>`}<p class="field-help">在途或补偿未结先对账；验收修订使旧核验失效，裁变不能改写验收。最终由宿主规则裁定。</p><div id="form-error" class="form-error" role="alert"></div><div id="governance-status" role="status"></div></div><div class="modal-footer"><button type="submit" class="button primary">呈交裁定</button></div></form>`
  },
  unavailableReason(action: string, attrs: string) {
    if (action === 'new-role' && !availableRoles.some(r => attrs.includes(`data-role="${r}"`))) return '尚未独立承旨'
    return ''
  },
  buttonAttrs(action: string, attrs: string) {
    if (action === 'new-role' && !availableRoles.some(r => attrs.includes(`data-role="${r}"`))) {
      return ' disabled title="此角色独立执行尚未实现"'
    }
    return ''
  },
  settings(esc: (text: any) => string, icon: (name: string) => string) {
    const s = data.settings
    return `<div class="settings-page"><div class="settings-scroll">
      <section class="panel" data-settings-section="workspace" data-settings-label="工作目录" data-settings-icon="folder"><div class="panel-head"><h2>工作目录与隔离</h2><span class="badge muted">按旨意所属项目办理</span></div><div class="form-body">
      <label for="settings-cwd">来源项目目录</label><textarea id="settings-cwd" readonly rows="3">${esc(data.projects.map((p: any) => `${p.name} · ${p.path}`).join('\n') || '暂无项目')}</textarea>
      <p class="field-help">下旨时选择项目。施工与交付在独立工作区完成，来源目录保留原状。</p><label for="isolation">工作区策略</label><select id="isolation" disabled><option>每旨独立 Git 副本，同仓协作互斥</option></select><p class="field-help">成果位置见交旨回奏；精确日志可接续，未结执行与证据不全保留待核现场。</p></div></section>
      <section class="panel" data-settings-section="execution" data-settings-label="执行与授权" data-settings-icon="shield"><div class="panel-head"><h2>执行与授权</h2></div><div class="form-body"><h3>来源会话能力</h3><p>来源模型：${esc(s.sourceModel ? `${s.sourceModel.provider} · ${s.sourceModel.model}` : '未选择')}<br>模型目录：${s.model === true ? '已核对' : '不可用或未读取'}<br>独立派单：${s.agents === true ? '具备 spawn / preset / schema' : '不可用或未读取'}<br>检查时刻：${esc(s.checkedAt ?? '未读取')}</p>${data.contextWarning || s.modelWarning ? `<p class="field-help" role="status">${esc(data.contextWarning || s.modelWarning)}</p>` : ''}<p class="field-help">目录核对不代表模型调用成功，办理时仍核对实际路由与执行能力。模型在宿主会话中选择，百官配置可指定各官模型。</p><button type="button" class="button secondary" data-action="refresh-capabilities">重查宿主能力</button><h3>宿主执行</h3><p>按来源模型承旨，文件工具仅限诏令范围。支持直答、S0 / S1 / M，以及经前置准奏的单仓 L / XL 依赖派单；生产、不可逆施工与跨仓动作停办。</p>
      <div class="form-divider"></div><h3>提交授权</h3><p>默认交付文件。提交、部署及回滚须由宿主按具体旨意与成果授权；提交使用独立交付副本，未知结果先对账。</p>
      <div class="form-divider"></div><h3>验证环境</h3><p>系统按验收拟定检查，无需预先配置命令。施工完成后在独立成果副本中实际运行，默认禁网、限制读写。${s.verificationIsolation === 'unavailable' ? '当前系统未提供已验隔离器，修改任务停办。' : s.verificationIsolation === 'oci-configured' ? '已配置容器核验；镜像与运行能力以开工探针为据，不可用时停办。' : 'macOS 单进程核验；多进程须配置容器能力，不可用时停办。'}</p>${s.allowedChecks?.length ? `<details><summary>预设环境</summary><pre class="document">${esc(JSON.stringify(s.allowedChecks, null, 2))}</pre></details>` : ''}<div class="form-divider"></div><h3>办理额度</h3><p>模型调用上限：${esc(s.maxCalls ?? '未读取')} 次<br>办理步骤上限：${esc(s.maxSteps ?? '未读取')} 步<br>Token 用量：见每旨持久累计计量</p><div class="form-divider"></div><h3>完成有据，才算交旨</h3><p>成果正文、实际验证、独立评审和版本化验收共同裁决。</p></div></section>
      <section class="panel" data-settings-section="appearance" data-settings-label="界面外观" data-settings-icon="sun"><div class="panel-head"><h2>界面外观</h2></div><div class="form-body">${appearanceControls(esc)}<p class="small">切换后预览，点击「保存」后生效；关闭放弃未保存修改。三个主题、两种布局共用真实台账。</p></div></section>
      <div data-settings-section="metrics" data-settings-label="办旨成效" data-settings-icon="list">${metricsPanel(esc)}</div>
      </div></div>`
  },
  beginSettings() { savedAppearance = { ...appearance } },
  cancelSettings() {
    if (!savedAppearance) return
    applyAppearance(savedAppearance)
    savedAppearance = undefined
    notify()
  },
  async saveSettings() {
    if (appearanceSaving) throw new Error('外观正在保存')
    const next = { ...appearance }
    appearanceSaving = true
    try {
      await call('save-appearance', next)
      savedAppearance = { ...next }
    } finally { appearanceSaving = false }
  },
  newForm(role: string, draft: string, esc: (text: any) => string, icon: (name: string) => string) {
    const selected = data.projects.find((p: any) => p.id === data.defaultProjectId)
    return `<form id="new-form"><div class="form-body intake-body">
      <div class="intake-field"><label for="new-project">项目 <span class="required">*</span></label><select id="new-project" name="projectId" required><option value="">选择项目</option>${data.projects.map((p: any) => `<option value="${esc(p.id)}"${p === selected ? ' selected' : ''}>${esc(p.name)}</option>`).join('')}</select>${data.projects.length ? '' : '<p class="field-help">暂无项目，请先在宿主添加工作区。</p>'}<div class="intake-project-path">${icon('folder')}<label for="new-cwd" class="sr-only">项目目录</label><input id="new-cwd" readonly value="${esc(selected?.path ?? '')}" placeholder="选择项目后显示目录"></div></div>
      <div class="intake-field intake-requirement"><div class="intake-label-line"><label for="requirement">旨意 <span class="required">*</span></label><span id="requirement-count" class="field-help">${draft.length} 字</span></div><textarea id="requirement" name="requirement" rows="5" placeholder="写下要办的事，以及怎样算办妥。&#10;例如：补齐 CSV 导出，核验逗号、换行与空值。" required>${esc(draft)}</textarea></div>
      <div class="intake-options"><div class="intake-field"><label for="entry-role">承旨官</label><select id="entry-role" name="role">${availableRoles.map(r => `<option${r === role ? ' selected' : ''}>${r}</option>`).join('')}</select></div><div class="intake-field"><label for="intake-grade">旨意品级</label><select id="intake-grade" name="requestedGrade"><option value="">自动判级</option>${['S0', 'S1', 'M', 'L', 'XL'].map(g => `<option value="${g}">${g}</option>`).join('')}</select></div></div>
      <div id="form-error" class="form-error" role="alert"></div>
      </div><div class="modal-footer"><span class="intake-footer-note">${icon('shield')}自动办理，遵循会话权限</span><button type="submit" class="button primary"${data.projects.length ? '' : ' disabled'}>${icon('plus')}颁旨开办</button></div></form>`
  },
  knowledgeForm(t: any, view: any, esc: (text: any) => string) {
    const task = t.raw?.task ?? {}
    const negatives = task.negative ?? []
    const label: Record<string, string> = { pending: '待专审', reviewed: '专审通过', rejected: '专审封驳', approved: '已批准入库', retired: '已退役' }
    const items = view.items ?? []
    const cards = items.map((c: any) => `<article class="document"><div><strong>${esc(c.scenario)}</strong> · ${esc(label[c.status] ?? c.status)}</div><p class="small mono">${esc(c.id)}</p><details class="artifact"><summary>经验正文与专审依据</summary><pre>${esc(JSON.stringify(c, null, 2))}</pre></details><button type="button" class="button ghost" data-action="knowledge-command" data-kind="get" data-candidate="${esc(c.id)}">重查候选</button>${c.status === 'pending' ? `<button type="button" class="button secondary" data-action="knowledge-command" data-kind="review" data-candidate="${esc(c.id)}">呈太史专审</button>` : ''}${c.status === 'reviewed' ? `<button type="button" class="button secondary" data-action="knowledge-command" data-kind="approve" data-candidate="${esc(c.id)}"${c.canApprove ? '' : ' disabled title="缺少宿主候选批准授权"'}>批准入库</button>` : ''}</article>`).join('')
    const search = view.search ? `<h3>适用经验 · ${view.search.status === 'hit' ? '有命中' : '无命中'}</h3>${(view.search.hits ?? []).map((hit: any) => `<article class="document"><div><strong>${esc(hit.candidate.scenario)}</strong></div><p>解法：${esc(hit.candidate.solution)}</p><p>适用条件：${esc(hit.candidate.conditions)}</p></article>`).join('') || '<p class="field-help">尚无经批准且适用本旨的经验。</p>'}<details class="artifact"><summary>检索依据与完整记录</summary><pre>${esc(JSON.stringify(view.search, null, 2))}</pre></details>` : ''
    return `<div class="form-body"><h3>本旨经验候选</h3><p class="field-help">候选须关联本旨已保存封驳。太史独立专审后，仍须宿主明确配置候选批准授权才可入库。</p><div><button type="button" class="button secondary" data-action="knowledge-command" data-kind="list">重查候选</button><button type="button" class="button secondary" data-action="knowledge-command" data-kind="search">查适用经验</button></div><div class="knowledge-results">${cards || '<p class="inline-empty">本旨暂无经验候选。</p>'}${view.nextCursor ? '<button type="button" class="button secondary" data-action="knowledge-command" data-kind="more">再查一页</button>' : ''}${search}</div><div id="knowledge-error" class="form-error" role="alert"></div><div id="knowledge-status" role="status"></div>${negatives.length ? `<details><summary>提出经验候选</summary><form id="knowledge-form" data-id="${esc(t.id)}"><label for="knowledge-round">来源封驳轮次</label><select id="knowledge-round" name="round">${negatives.map((n: any) => `<option value="${esc(n.round)}">第 ${esc(n.round)} 轮 · ${esc(n.reason?.slice(0, 100) ?? '')}</option>`).join('')}</select>${[['scenario', '适用场景'], ['failure', '失败表现'], ['cause', '根因'], ['solution', '解法'], ['conditions', '适用条件']].map(([key, name]) => `<label for="knowledge-${key}">${name}</label><textarea id="knowledge-${key}" name="${key}" rows="2" required></textarea>`).join('')}<label for="knowledge-keywords">检索关键词（逗号分隔）</label><input id="knowledge-keywords" name="keywords" required><p class="field-help">关键词应能在适用场景或适用条件中回查。</p><button type="submit" class="button primary">呈交经验候选</button></form></details>` : '<p class="field-help">本旨暂无已保存封驳，暂不能提出经验候选。</p>'}</div>`
  },
  resumeForm(t: any, esc: (text: any) => string) {
    const blocked = resumeBlocked(t)
    return `<form id="resume-form" data-id="${esc(t.id)}"><div class="form-body"><div class="resume-condition"><h3>${esc(t.stop?.reason ?? '等待奉行')}</h3><p>${esc(t.stop?.condition ?? '由后端核对前置条件后续办')}</p></div><p class="field-help">续办条件由规则层裁决，已有成果和封驳记录保留。</p>${blocked ? `<p class="unavailable-reason">${esc(blocked)}</p>` : ''}<div class="layout-actions">${w.NPCUI.governanceActions(t, esc)}</div><div id="form-error" class="form-error" role="alert"></div></div>${!blocked && t.status === 'stopped' && t.stop?.kind !== 'breaker' ? '<div class="modal-footer"><button type="submit" class="button primary">复旨续办</button></div>' : ''}</form>`
  },
}
document.addEventListener('change', event => {
  const field = event.target as HTMLSelectElement
  const kind = field.id === 'design-choice' ? 'design' : field.id === 'layout-choice' ? 'layout' : field.id === 'appearance-theme-choice' ? 'theme' : null
  if (!kind || appearanceSaving) return
  if (!savedAppearance) return
  const feedback = document.getElementById('appearance-error')
  if (feedback) feedback.textContent = ''
  applyAppearance({ ...appearance, [kind]: field.value, ...(kind === 'design' ? { theme: designs.find(d => d.id === field.value)?.theme } : {}) })
  notify()
})
document.addEventListener('change', event => {
  const target = event.target as HTMLSelectElement
  if (target.id !== 'new-project') return
  const directory = document.getElementById('new-cwd') as HTMLInputElement | null
  if (directory) directory.value = data.projects.find((p: any) => p.id === target.value)?.path ?? ''
})
// 游标由会话桥维护；活跃页每 2 秒、空闲页每 30 秒查询变化，隐藏时停止。
const poll = { timer: undefined as ReturnType<typeof setTimeout> | undefined }
const busy = () => Array.isArray(data.tasks) && data.tasks.some((task: any) => task.status === 'running' || task.status === 'queued')
  || location.hash === '#court' && ['running', 'cancelling'].includes(data.court?.session?.execution?.status)
function schedule(delay?: number) {
  if (poll.timer !== undefined) { clearTimeout(poll.timer); poll.timer = undefined }
  if (disposed || document.visibilityState === 'hidden') return
  const wait = delay ?? (busy() ? 2000 : 30000)
  if (!wait) return
  poll.timer = setTimeout(() => { void refresh().finally(() => schedule()) }, wait)
}
function pull() {
  if (document.visibilityState === 'hidden') { schedule(); return }
  if (!disposed) void refresh().finally(() => schedule())
}
document.addEventListener('visibilitychange', pull)
window.addEventListener('focus', pull)
window.addEventListener('hashchange', pull)
window.addEventListener('pagehide', () => {
  disposed = true
  if (poll.timer !== undefined) clearTimeout(poll.timer)
  poll.timer = undefined
  for (const request of pending.values()) { clearTimeout(request.timer); request.reject(new Error('界面已关闭')) }
  pending.clear()
})
schedule()
