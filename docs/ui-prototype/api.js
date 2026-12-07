/* 原型服务层。以下接口为设计交接建议，不表示当前插件已支持全部字段。
 * TODO replace: 换成真实宿主接口时保留校验、版本关联、权限与失败语义。
 * 这里不请求网络、不创建子会话、不修改用户文件或真实配置。
 */
(() => {
  const key = window.NPCPrototypeStorageKey || 'dsh-supernpc-ui-prototype-v1'
  const fresh = () => JSON.parse(JSON.stringify({ tasks: NPCMock.tasks, projects: NPCMock.projects, audit: NPCMock.audit, settings: NPCMock.settings, court: NPCMock.court, morning: NPCMock.morning }))
  let db = fresh()
  let storageWarning = ''
  try {
    const raw = localStorage.getItem(key) ?? localStorage.getItem(key.replace('dsh-supernpc-', 'dsh-onenpc-'))
    if (raw) {
      const parsed = JSON.parse(raw)
      if (!Array.isArray(parsed.tasks) || !Array.isArray(parsed.audit) || !parsed.settings || parsed.tasks.some(t => !Array.isArray(t.rounds) || !t.rounds.length || !Array.isArray(t.acceptance) || !t.budget || !['running', 'queued', 'stopped', 'delivered', 'canceled'].includes(t.status) || t.rounds.some(r => !Array.isArray(r.nodes)))) throw new Error('原型数据结构不完整')
      db = parsed
    }
  } catch {
    storageWarning = '原型本地数据不可读取，已用内存示例打开；原存储未清除。'
  }
  db.tasks.forEach(t => {
    if (NPCMock.tasks.some(seed => seed.id === t.id && seed.cwd === t.cwd)) NPCRecords.correctSeedIdentities(t)
    NPCRecords.migrate(t)
  })
  // 仅补原型旧示例的项目元数据；不改原旨、工作目录或用户已有名称。
  if (!Array.isArray(db.projects)) db.projects = JSON.parse(JSON.stringify(NPCMock.projects))
  db.tasks.forEach(t => {
    const seed = NPCMock.tasks.find(item => item.id === t.id && item.cwd === t.cwd)
    if (!t.projectId && !t.projectName && seed?.projectId) {
      t.projectId = seed.projectId
      t.projectName = seed.projectName
    }
  })
  const delay = (ms = 280) => new Promise(resolve => setTimeout(resolve, ms))
  const copy = value => JSON.parse(JSON.stringify(value))
  const officialRoles = NPCMock.roles.map(r => ({ ...r, id: r.name,
    prompt: window.NPCRolePrompts.roles[r.name].prompt, instructions: '', model: null, revision: 0, customized: false }))
  db.roles ||= copy(officialRoles)
  db.roles = db.roles.map(r => ({ ...officialRoles.find(o => o.id === r.id), ...r,
    prompt: r.prompt === window.NPCRolePrompts.originals[r.id]?.prompt || r.prompt === undefined
      ? officialRoles.find(o => o.id === r.id)?.prompt : r.prompt }))
  async function roleConfig(id) {
    await delay()
    const official = officialRoles.find(r => r.id === id)
    if (!official) throw new Error('角色不存在')
    return copy({ config: db.roles.find(r => r.id === id) || official, official, sessionId: 'prototype',
      sourceModel: null, models: [{ provider: 'demo', id: 'example', name: '示例模型（仅模拟）' }], warnings: [] })
  }
  async function saveRoleConfig(payload) {
    await delay()
    const official = officialRoles.find(r => r.id === payload.roleId)
    const current = db.roles.find(r => r.id === payload.roleId)
    if (!official || current.revision !== payload.expectedRevision) throw new Error('角色配置版本冲突，请重新打开')
    const config = { ...official, ...(payload.fields || {}), revision: current.revision + 1, customized: payload.fields !== null }
    db.roles = db.roles.map(r => r.id === config.id ? config : r)
    save()
    return copy({ config })
  }
  if (!db.court || !Array.isArray(db.court.roster)) db.court = copy(NPCMock.court)
  // 旧原型只追加缺失名册；已有职掌、点将与历史记录保持原样。
  for (const official of NPCMock.court.roster) {
    if (!db.court.roster.some(o => o.id === official.id)) db.court.roster.push(copy(official))
  }
  db.court.positions ||= {}
  for (const [id, position] of Object.entries(NPCMock.court.positions)) db.court.positions[id] ||= copy(position)
  if (!db.morning || !Array.isArray(db.morning.items)) db.morning = copy(NPCMock.morning)
  function save() {
    try { localStorage.setItem(key, JSON.stringify(db)) } catch { storageWarning = '浏览器无法保存原型状态，本次操作仅在当前页面有效。' }
  }
  function log(t, action, detail, actor = '系统', node = null) {
    const timestamp = new Date().toISOString()
    const event = { id: `EV-${timestamp}-${db.audit.length + 1}`, timestamp, at: new Date().toLocaleTimeString('zh-CN', { hour12: false }), task: t?.id || '—', actor, action, detail }
    if (t) {
      event.context = { status: t.status, tier: t.tier, stop: copy(t.stop || null) }
      if (/交付|交旨/.test(action) && t.delivery) event.report = t.delivery
    }
    if (node) {
      Object.assign(event, { node: node.id, round: t.rounds.at(-1).n, version: node.version, attempt: node.latestAttempt || null })
      node.events ||= []
      node.events.push(copy(event))
      const attempt = node.attempts?.find(a => a.id === node.latestAttempt)
      if (attempt && !attempt.finishedAt) attempt.events.push(copy(event))
    }
    db.audit.unshift(event)
    if (t) t.updated = '刚刚'
    save()
  }
  function getTask(id) {
    const t = db.tasks.find(t => t.id === id)
    if (!t) throw new Error('任务不存在')
    return t
  }
  function complete(t) {
    NPCRecords.invalidate(t)
    if (t.acceptance.some(a => a.state !== 'pass' || !NPCRecords.resolveEvidence(t, a))) {
      t.status = 'stopped'
      t.stop = { kind: 'evidence', reason: '验收尚缺当前版本的完整证据', condition: '补齐逐项成果与核验关联后续办', node: t.rounds.at(-1).nodes.at(-1).id }
      log(t, '缺证据停办', t.stop.reason)
      return
    }
    t.status = 'delivered'
    t.stop = null
    const version = t.rounds.at(-1).nodes.at(-1).version
    t.delivery = `原型模拟交付：${t.title}。验收条目均已关联示例证据；最终版本 ${version}。${db.settings.autoCommit ? '原型配置允许提交，但未执行真实 Git 操作。' : '提交未授权，示意交付文件与 diff。'}`
    log(t, '模拟交付', '验收与报告已记录；未执行真实任务')
  }
  // GET /tasks -> {tasks,audit,settings,storageWarning}，仅前端模拟。
  async function snapshot() { await delay(); return copy({ ...db, storageWarning }) }
  // POST /tasks {requirement,role,cwd,scenario,mode} -> {task}
  async function createTask({ requirement, role, cwd, scenario, mode, requestedGrade }) {
    if (requestedGrade && !['S0', 'S1', 'M', 'L', 'XL'].includes(requestedGrade)) throw new Error('下旨品级无效')
    await delay(450)
    const text = requirement.trim()
    if (!text) throw new Error('请填写任务需求')
    if (scenario !== 'straight' && !cwd.trim()) throw new Error('修改任务需要工作目录')
    const number = Math.max(28, ...db.tasks.map(t => Number(t.id.replace('TASK-', '')) || 0)) + 1
    const title = text.replace(/^\/npc\s*/, '').replace(/^@(npc|中书令|工部尚书)\s*/, '').slice(0, 56)
    const t = {
      id: `TASK-${String(number).padStart(3, '0')}`, title, requirement: text, role, cwd: cwd.trim(),
      requestedGrade: requestedGrade || undefined,
      tier: scenario === 'straight' ? '直答' : ['S0', 'S1', 'M', 'L', 'XL'][Math.max(2, ['S0', 'S1', 'M', 'L', 'XL'].indexOf(requestedGrade))],
      origin: '看板下旨', status: mode === 'draft' ? 'queued' : 'running', branch: `npc/task-${number}`,
      at: '刚刚', updated: '刚刚', range: '本地示例任务目录', archived: false, rejected: 0, stop: null, delivery: null,
      budget: { calls: 0, maxCalls: 24, tokens: 0, maxTokens: 300000, steps: 0, maxSteps: 40 },
      acceptance: [{ id: 'A1', text: '原始需求已满足且产物可访问', state: 'todo', evidence: 'N3' }, { id: 'A2', text: '必要验证与独立评审有据通过', state: 'todo', evidence: 'N4' }],
      rounds: [{ n: 1, goal: text, nodes: NPCMock.nodesFor(title, -1) }], demoScenario: scenario
    }
    if (scenario === 'straight') {
      t.cwd = '无需工作目录'
      t.rounds[0].nodes = [{ ...t.rounds[0].nodes[0], kind: '承办', artifacts: [] }]
      t.acceptance = [{ id: 'A1', text: '产生有效的需求回答', state: 'todo', evidence: 'N1' }]
    }
    const project = db.projects.find(p => p.path === t.cwd)
    if (project) { t.projectId = project.id; t.projectName = project.name }
    if (mode !== 'draft' && ((!db.settings.agents && scenario !== 'straight') || !db.settings.model || scenario === 'missing')) {
      t.status = 'stopped'
      t.stop = { kind: 'capability', reason: !db.settings.model ? '缺少可用模型' : '缺少子会话执行能力', condition: '恢复模型与所需执行能力后继续', node: 'N1' }
      t.rounds[0].nodes[0].state = 'blocked'
    }
    db.tasks.unshift(t)
    log(t, mode === 'draft' ? `保存${NPCStatus.get('task', 'queued').label}` : '受理并自动委托', '一次建单，按必要流程办理；原型模拟')
    if (t.stop) log(t, '能力缺失停办', t.stop.reason, '系统', t.rounds[0].nodes[0])
    return copy(t)
  }
  const runners = new Map()
  // 模拟自动流转，仅新任务或恢复后的任务使用；页面关闭后定时器停止。
  async function run(id, changed) {
    if (runners.has(id)) return
    const runToken = Symbol(id)
    runners.set(id, runToken)
    try {
      const t = getTask(id)
      let round = t.rounds.at(-1)
      for (let index = 0; index < round.nodes.length; index++) {
        const node = round.nodes[index]
        if (node.state === 'done') continue
        if (t.status !== 'running' || runners.get(id) !== runToken) return
        if (t.budget.calls >= t.budget.maxCalls || t.budget.steps >= t.budget.maxSteps || t.budget.tokens >= t.budget.maxTokens) {
          t.status = 'stopped'
          t.stop = { kind: 'budget', reason: '本任务预算已用满，停止后续调度', condition: '明确调整预算或另起方案；本原型保留停止记录', node: node.id }
          node.state = 'blocked'
          log(t, '预算停机', '未越界开始下一步', '系统', node)
          NPCRecords.finish(node, t.stop.reason)
          save(); changed(); return
        }
        // 未结束的旧派发先留档；刷新后也不覆盖已有输入。
        if (node.attempts?.some(a => a.id === node.latestAttempt && !a.finishedAt)) {
          node.state = 'blocked'
          NPCRecords.finish(node, '旧模拟执行已中断，重新派发')
        }
        node.input = NPCMock.contextFor(t, round, node)
        node.start = new Date().toLocaleTimeString('zh-CN', { hour12: false })
        node.end = '—'
        node.state = 'running'
        node.output = null
        node.verification = null
        node.events = []
        node.docs = node.docs.filter(d => d.type !== '回奏')
        NPCRecords.begin(t, round, node)
        NPCRecords.invalidate(t)
        log(t, '奉旨开办（模拟）', `${NPCStatus.get('node', 'pending').label} → ${NPCStatus.get('node', 'running').label}；派发输入已保存 · ${node.version}`, node.kind === '立项' ? '中书令' : '尚书令', node)
        changed()
        await delay(650)
        if (t.status !== 'running' || runners.get(id) !== runToken) return
        t.budget.calls++; t.budget.steps++; t.budget.tokens += 1600
        if (t.demoScenario === 'reject' && node.kind === '初审' && t.rejected === 0) {
          t.rejected++
          node.state = 'rejected'
          node.output = '驳：边界输入未覆盖，请补齐独立验证。（原型模拟）'
          node.end = new Date().toLocaleTimeString('zh-CN', { hour12: false })
          node.docs.push({ type: '封驳', from: node.role, at: node.end, version: node.version, text: node.output })
          node.verification = { id: `${node.latestAttempt}/V1`, actor: node.role, command: '边界核对（模拟）', output: node.output, result: 'fail', version: node.version, targets: NPCRecords.targets(round, node) }
          log(t, '封驳（模拟）', `${NPCStatus.get('node', 'running').label} → ${NPCStatus.get('node', 'rejected').label}；v1 不予放行`, node.role, node)
          NPCRecords.finish(node)
          NPCRecords.bind(t, round, node)
          const previous = round
          const start = previous.nodes.findIndex(n => n.kind === '施工')
          if (start < 0) throw new Error('封驳返工缺少施工节点')
          round = {
            n: previous.n + 1, reason: '封驳返工', previousRound: previous.n,
            goal: `${previous.goal}；按第 ${previous.n} 轮封驳补齐边界验证`,
            nodes: previous.nodes.map((n, i) => {
              const next = copy(n)
              next.attempts = []; next.latestAttempt = null; next.events = []; next.history = []
              next.input = null; next.verification = null
              if (i < start) {
                next.carriedFrom = { round: previous.n, node: n.id, attempt: n.latestAttempt, version: n.version }
              } else {
                next.version = `v${t.rejected + 1}`
                next.state = 'pending'; next.output = null; next.start = '—'; next.end = '—'
                next.docs = next.docs.filter(d => d.type === '诏令')
                next.artifacts = (next.artifacts || []).map(({ id, version, ...a }) => a)
              }
              return next
            })
          }
          round.nodes[start].docs.push(...node.docs.filter(d => d.type === '封驳').map(d => ({ ...copy(d), round: previous.n })))
          t.rounds.push(round)
          NPCRecords.invalidate(t)
          log(t, '奉旨重做（模拟）', `第 ${previous.n} 轮被驳，保留旧轮原文；进入第 ${round.n} 轮施工返工`, '尚书令', round.nodes[start])
          index = start - 1
          changed()
          continue
        }
        node.state = 'done'
        node.end = new Date().toLocaleTimeString('zh-CN', { hour12: false })
        node.output = `${node.kind}已办结（原型模拟）。本轮目标：${round.goal}；成果版本 ${node.version}，未执行真实任务。`
        node.docs = node.docs.filter(d => d.type !== '回奏')
        node.docs.push({ type: '回奏', from: node.role, at: node.end, text: node.output })
        if (['初审', '复审', '验收'].includes(node.kind)) node.verification = { id: `${node.latestAttempt}/V1`, actor: node.role, command: 'node --test tests/export.test.js', output: '原型示例输出：8 项通过，0 项失败。未真实运行。', result: 'pass', version: node.version, targets: NPCRecords.targets(round, node) }
        log(t, `${node.kind}办结（模拟）`, `${NPCStatus.get('node', 'running').label} → ${NPCStatus.get('node', 'done').label}；示例证据版本 ${node.version}`, node.role, node)
        NPCRecords.finish(node)
        NPCRecords.bind(t, round, node)
        save()
        changed()
      }
      if (t.status === 'running') { complete(t); changed() }
    } finally { if (runners.get(id) === runToken) runners.delete(id) }
  }
  // POST /tasks/:id/action {action,reason,confirmed} -> {task}
  async function taskAction(id, action, options = {}) {
    await delay()
    const t = getTask(id)
    if (action === 'archive') { t.archived = !t.archived; log(t, t.archived ? '归档' : '取消归档', '仅改变可见性，任务状态与证据未删除', '用户') }
    else if (action === 'stop') {
      if (!['running', 'queued'].includes(t.status)) throw new Error('当前任务不能叫停')
      runners.delete(id)
      t.status = 'stopped'; t.stop = { kind: 'user', reason: '用户主动叫停，示例执行已停止', condition: '确认继续后从未完成节点恢复', node: t.rounds.at(-1).nodes.find(n => n.state !== 'done')?.id || 'N1' }
      const node = t.rounds.at(-1).nodes.find(n => n.id === t.stop.node)
      if (node && ['pending', 'running', 'blocked'].includes(node.state)) node.state = 'blocked'
      if (node?.latestAttempt) node.end = new Date().toLocaleTimeString('zh-CN', { hour12: false })
      log(t, '叫停', '停止新调度并保留已有产物', '用户', node)
      if (node) NPCRecords.finish(node, t.stop.reason)
    } else if (action === 'resume') {
      if (!['stopped', 'queued'].includes(t.status)) throw new Error('当前状态不能恢复')
      if (t.stop && !options.confirmed) throw new Error('请先确认恢复前置条件')
      if (t.stop?.kind === 'budget') throw new Error('预算仍已用满；本原型不提供预算扩容，请另建示例任务')
      if (t.stop?.kind === 'breaker' && !options.reason?.trim()) throw new Error('请记录新方案，不能原样重开')
      if (!db.settings.model || (!db.settings.agents && t.tier !== '直答')) throw new Error('当前原型配置仍缺少必要能力，请先到执行设置恢复')
      if (t.stop?.kind === 'breaker') { t.rejected = 0; log(t, '断路器显式重置', `新方案：${options.reason}；历史封驳保留`, '用户') }
      const node = t.rounds.at(-1).nodes.find(n => n.id === t.stop?.node) || t.rounds.at(-1).nodes.find(n => n.state !== 'done')
      t.status = 'running'; t.stop = null; t.demoScenario = 'success'
      t.rounds.at(-1).nodes.forEach(n => { if (n.state !== 'done') n.state = 'pending' })
      log(t, '恢复', '前置已确认，继续未完成步骤，不重做已完成节点', '用户', node)
    } else if (action === 'cancel') {
      if (['delivered', 'canceled'].includes(t.status)) throw new Error('该任务已经结案')
      runners.delete(id)
      t.status = 'canceled'; t.stop = null
      const node = t.rounds.at(-1).nodes.find(n => n.state === 'running')
      if (node) {
        node.state = 'blocked'
        node.end = new Date().toLocaleTimeString('zh-CN', { hour12: false })
        log(t, '撤旨中断办差', '当前执行终止并留档', '用户', node)
        NPCRecords.finish(node, '用户撤旨')
      }
      log(t, '取消', '任务不再推进，文件与审计保留', '用户')
    } else if (action === 'tier') {
      throw new Error('品级只能在下旨时自定义，受理后不支持人工改级')
    } else throw new Error('动作不支持')
    save(); return copy(t)
  }
  // POST /config {cwd,agents,model,isolation,autoCommit,theme} -> {settings}
  async function updateSettings(settings) { await delay(); db.settings = { ...db.settings, ...settings }; log(null, '原型配置保存', '配置仅影响模拟数据，不更改宿主权限', '用户'); return copy(db.settings) }
  function exportTask(id) {
    const t = getTask(id)
    return copy({ ...t, schemaVersion: 2, exportedAt: new Date().toISOString(), source: 'mock-only', audit: db.audit.filter(e => e.task === id), ledger: NPCLedger.index(t, db.audit) })
  }
  // 原型里的朝议只演示界面流转，规则与降级由插件规则层裁决。
  let courtSeq = Math.max(0, ...[...db.court.sessions, db.court.session, ...Object.values(db.court.archives || {})]
    .filter(Boolean).map(s => /^COURT-(\d+)$/.exec(s.id)?.[1]).map(value => Number(value) || 0)) + 1
  let courtTimer = null
  if (db.court.session?.execution?.status === 'running') db.court.session.execution = { status: 'idle', automatic: false }
  function scheduleCourt(session) {
    courtTimer = setTimeout(async () => {
      courtTimer = null
      if (db.court.session !== session || !session.execution?.automatic) return
      await court('advance', { sessionId: session.id, previewAutomatic: true })
      if (session.phase === 'running' && session.execution?.automatic) scheduleCourt(session)
      else session.execution = { status: 'idle', automatic: false }
      save()
      window.NPCAppRender?.()
    }, 700)
  }
  async function court(action, payload = {}) {
    await delay(140)
    const c = db.court
    if (!c) throw new Error('原型没有朝议示例数据')
    if (action === 'fate') return { fate: c.fate[Math.floor(Math.random() * c.fate.length)] }
    const session = c.session
    const archived = id => {
      const target = session?.id === id ? session : c.archives?.[id] || c.sessions.find(s => s.id === id)
      if (!target || !Array.isArray(target.statements) || !Array.isArray(target.emperorNotes)) throw new Error('该场仅存摘要，议政原文未留档')
      return target
    }
    if (action === 'view' && payload.sessionId !== undefined) return { session: copy(archived(payload.sessionId)) }
    if (action === 'markdown') {
      const target = archived(payload.sessionId || session?.id || c.sessions.at(-1)?.id)
      if (!target) throw new Error('没有可导出的朝议')
      return { markdown: `# 朝堂议政 · ${target.topic.title}\n\n- 场次：${target.id}\n\n${target.topic.prompt || ''}\n\n## 奏对\n\n${target.statements.map(s => `${s.name} · 第 ${s.round} 轮 · ${s.mode}${s.error ? ` · ${s.error}` : ''}\n${s.text}`).join('\n\n')}\n\n## 上谕\n\n${target.emperorNotes.map(n => n.text).join('\n\n')}\n\n## 散朝纪要\n\n${target.summary?.text || '未留纪要'}\n\n（原型示例，仅供预览）` }
    }
    if (action === 'start') {
      const ids = (Array.isArray(payload.officials) && payload.officials.length ? payload.officials : c.defaults).filter(id => c.roster.some(o => o.id === id))
      if (ids.length < 2) throw new Error('至少要有两位官员上殿')
      if (!String(payload.title || '').trim()) throw new Error('朝议得有议题')
      c.session = {
        id: `COURT-${courtSeq}`, topic: { title: String(payload.title).trim(), prompt: String(payload.prompt || '').trim() },
        officials: ids, round: 1, cursor: 0, maxRounds: Math.min(Math.max(Number(payload.maxRounds) || 2, 1), 4),
        phase: 'running', statements: [], emperorNotes: [], summary: null, mode: 'sim',
        createdAt: new Date().toISOString(), concludedAt: null
      }
      courtSeq += 1
    } else if (action === 'advance') {
      if (!session || session.phase !== 'running') throw new Error('此刻无人可奏')
      if (payload.previewAutomatic && !session.execution?.automatic) return { court: copy(c) }
      const official = c.roster.find(o => o.id === session.officials[session.cursor % session.officials.length])
      session.statements.push({
        at: new Date().toISOString(), officialId: official.id, name: official.name, emoji: official.emoji, role: official.role,
        round: session.round, text: `${official.name}奏：此事当先核实数，再定章程，容臣具细目呈上。`, mode: 'sim', error: '原型未接模型，以下为拟对'
      })
      session.cursor += 1
      if (session.cursor % session.officials.length === 0) {
        if (session.round >= session.maxRounds) session.phase = 'ready'
        else session.round += 1
      }
    } else if (action === 'auto') {
      if (!session || session.phase !== 'running') throw new Error('此刻无人可奏')
      if (session.execution?.status === 'running') throw new Error('朝议正在奏对')
      session.execution = { status: 'running', automatic: true }
      scheduleCourt(session)
    } else if (action === 'cancel') {
      if (courtTimer !== null) clearTimeout(courtTimer)
      courtTimer = null
      if (session) session.execution = { status: 'idle', automatic: false }
    } else if (action === 'say') {
      if (!session) throw new Error('尚未开殿')
      if (session.phase === 'concluded') throw new Error('已散朝，不能再下上谕')
      const text = String(payload.text || '').trim()
      if (!text) throw new Error('上谕不能为空')
      session.emperorNotes.push({ at: new Date().toISOString(), text })
    } else if (action === 'conclude') {
      if (!session) throw new Error('尚未开殿')
      if (session.phase === 'concluded') throw new Error('这场朝议已经散了')
      session.phase = 'concluded'
      session.concludedAt = new Date().toISOString()
      session.summary = { text: '门下省归拢：先核实数，再定章程，限五日具奏。（原型示例纪要）', mode: 'local' }
      c.archives ||= {}
      c.archives[session.id] = copy(session)
      c.sessions.push({ id: session.id, topic: session.topic, phase: 'concluded', round: session.round, maxRounds: session.maxRounds, officials: session.officials, statements: session.statements.length, notes: session.emperorNotes.length, hasSummary: true, createdAt: session.createdAt, concludedAt: session.concludedAt, mode: session.mode })
    } else if (action !== 'view') throw new Error('未知的朝议动作')
    save()
    return { court: copy(c) }
  }
  async function morning(action = 'view') {
    await delay(160)
    if (!db.morning) throw new Error('原型没有朝报示例数据')
    if (action === 'refresh') {
      db.morning.generatedAt = new Date().toISOString()
      db.morning.ageSec = 0
      db.morning.stale = false
      save()
    }
    return { morning: copy(db.morning) }
  }
  // 独立原型沿用正式渲染器的读取接口；示例库很小，只有一页，不伪造宿主游标。
  async function detail(id) {
    const task = db.tasks.find(t => t.id === id)
    if (!task) throw new Error('旨意不存在')
    return copy({ ...task, audit: db.audit.filter(e => e.task === id), auditPage: { hasMore: false, nextCursor: null } })
  }
  window.NPCAPI = { snapshot, createTask, taskAction, updateSettings, run, exportTask, court, morning, roleConfig, saveRoleConfig,
    detail, audit: detail, moreTasks: snapshot, refresh: snapshot, retryBoard: snapshot,
    context: async () => copy({ court: db.court, morning: db.morning, settings: db.settings }),
    read: () => copy({ ...db, hasMore: false, storageWarning }) }
})()
