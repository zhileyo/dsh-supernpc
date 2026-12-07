/* 集中模拟数据。所有产物、验证及调用数字仅用于设计演示。 */
(() => {
  const roles = [
    ['中书令', '中书省', '统筹与交付', '理解需求、判级、拆解、仲裁与验收', '总入口'],
    ['门下侍中', '门下省', '独立复审', '只审不改，基于证据行使封驳权', '质量门'],
    ['尚书令', '尚书省', '协调与派单', '组织六部、跟踪前置依赖与执行进度', '调度'],
    ['工部尚书', '六部', '工程施工', '按诏令范围实施，提供产物与验证记录', '执行'],
    ['刑部尚书', '六部', '测试与初审', '独立验证、审查缺陷与安全问题', '质量门'],
    ['户部尚书', '六部', '环境准备', '按需准备依赖、环境和资源', '执行'],
    ['兵部尚书', '六部', '构建与部署', '在已授权范围完成构建和部署', '执行'],
    ['礼部尚书', '六部', '文档同步', '交付说明、用户文档与使用指引', '执行'],
    ['吏部尚书', '六部', '台账管理', '维护任务档案、分工与执行记录', '台账'],
    ['太史令', '外协', '经验沉淀', '记录可检索经验与适用条件', 'P1'],
    ['御史台', '外协', '独立稽核', '审视越范围、跳质量门与验收篡改', 'P1'],
    ['翰林学士', '外协', '规划支持', '按需提供研究与体系规划', '按需']
  ].map(([name, org, duty, description, tag]) => ({ name, org, duty, description, tag }))
  const kinds = ['立项', '拆解', '施工', '初审', '复审', '收口', '验收', '交付']
  const actors = ['中书令', '中书令', '工部尚书', '刑部尚书', '门下侍中', '中书令', '中书令', '中书令']
  function nodesFor(title, completed = 3, version = 'v1') {
    return kinds.map((kind, i) => ({
      id: `N${i + 1}`, kind, role: actors[i], state: i < completed ? 'done' : i === completed ? 'running' : 'pending',
      version, start: '16:24', end: i < completed ? '16:26' : '—',
      docs: [
        { type: '诏令', from: '中书令', at: '16:24', text: `本轮目标：${title}\n改动范围：src/export/**、tests/export.test.js\n前置：隔离工作区与验收 A1/A2 已确认\n禁止：修改无关文件；降低验收标准\n验证：覆盖边界输入与正常输出。` },
        { type: '回奏', from: actors[i], at: '16:26', text: i < completed ? `${kind}已完成。产物版本 ${version}，范围核对通过；具体证据见产物与验证页。此记录为原型模拟。` : `${kind}尚未完成，后续结论待核验。` }
      ],
      artifacts: [{ name: 'src/export/csv.js', type: 'diff', summary: '+24 −6', content: `diff --git a/src/export/csv.js b/src/export/csv.js\n--- a/src/export/csv.js\n+++ b/src/export/csv.js\n@@ -1,3 +1,6 @@\n-export const csv = rows => rows.join('\\n')\n+const quote = value => '"' + String(value).replaceAll('"', '""') + '"'\n+export const csv = rows =>\n+  rows.map(row => row.map(quote).join(',')).join('\\r\\n')\n+// 空值、逗号、换行与引号均有测试覆盖` }],
      verification: i < completed && ['初审', '复审', '验收'].includes(kind) ? { command: 'node --test tests/export.test.js', output: '# tests 8\n# pass 8\n# fail 0\n范围比对：2 个任务文件，无越范围改动', actor: actors[i], version, result: 'pass' } : null
    }))
  }
  const projects = [
    { id: 'p-shop', name: '导出管理台', path: '~/workspace/shop-console' },
    { id: 'p-npc', name: '三省六部', path: '~/workspace/dsh-supernpc' },
    { id: 'p-report', name: '报表工具', path: '~/workspace/report-tool' }
  ]
  function task(id, title, status, tier, completed, extra = {}) {
    const project = projects.find(p => p.path === (extra.cwd || '~/workspace/shop-console'))
    return {
      id, title, requirement: `${title}。保持现有调用方式，补齐边界验证与使用说明。`, status, tier,
      origin: '/npc', role: '中书令', cwd: '~/workspace/shop-console', branch: `npc/${id.toLowerCase()}`,
      projectId: project?.id, projectName: project?.name,
      range: 'src/export/** · tests/export.test.js', at: '16:24', updated: '16:29',
      budget: { calls: 8, maxCalls: 24, tokens: 48620, maxTokens: 300000, steps: completed + 1, maxSteps: 40 },
      acceptance: [
        { id: 'A1', text: '按需求产生可访问的实际交付文件', state: completed >= 3 ? 'pass' : 'todo', evidence: 'N3' },
        { id: 'A2', text: '边界输入与正常输出经独立验证', state: completed >= 4 ? 'pass' : 'todo', evidence: 'N4' },
        { id: 'A3', text: '最终版本与已授权改动范围一致', state: completed >= 7 ? 'pass' : 'todo', evidence: 'N7' }
      ],
      rounds: [{ n: 1, goal: title, nodes: nodesFor(title, completed) }], rejected: 0, stop: null, delivery: null, archived: false,
      ...extra
    }
  }
  const tasks = [
    task('TASK-028', '补齐 CSV 导出的转义与边界验证', 'running', 'M', 3),
    task('TASK-027', '修复导出大文件时的内存占用', 'running', 'L', 2, { rejected: 1, origin: '@npc' }),
    task('TASK-026', '完善项目安装说明与 macOS 示例', 'stopped', 'S1', 2, { stop: { kind: 'evidence', reason: '新增文档只有路径，缺少可读取正文', condition: '补齐文件快照和独立核验记录', node: 'N4' }, cwd: '~/workspace/dsh-supernpc' }),
    task('TASK-025', '添加字段勾选与导出顺序配置', 'stopped', 'M', 2, { stop: { kind: 'restart', reason: '宿主重启，旧执行是否终止尚未确认', condition: '核对会话与产物，确认已中断或已完成', node: 'N3' }, origin: '召 NPC' }),
    task('TASK-024', '增加导出完成通知与使用说明', 'delivered', 'M', 8, { delivery: '已完成导出通知与使用说明。验收 A1、A2、A3 全部通过，最终版本 v1；提交未授权，交付文件和验证证据。', cwd: '~/workspace/report-tool' }),
    task('TASK-023', '修正日期字段导出的时区处理', 'queued', 'S1', -1, { stop: { kind: 'conflict', reason: '与 TASK-028 使用同一工作目录，等待范围锁释放', condition: '前置任务收口并确认新基线', node: 'N3' } }),
    task('TASK-022', '解释本地提交与最终交付的区别', 'delivered', '直答', 8, { delivery: '本地提交保存一个版本；最终交付还需产物可访问、质量门针对最终版本通过、逐项验收有证据以及交付报告可访问。', cwd: '无需工作目录' }),
    task('TASK-021', '重构批量导出的任务队列', 'stopped', 'XL', 2, { rejected: 3, stop: { kind: 'breaker', reason: '累计三次封驳，已停止继续修补', condition: '记录新的方案或角色安排后显式重置', node: 'N3' } })
  ]
  tasks[1].rounds[0].nodes[2].version = 'v2'
  tasks[1].rounds[0].nodes[2].docs.push({ type: '封驳', from: '刑部尚书', at: '16:21', text: '驳。v1 在十万行导出时仍全量拼接，超过任务验收的内存要求。请采用分批写入并补足大数据量验证；保留旧版负证据。' })
  const rework = tasks[1]
  const previous = JSON.parse(JSON.stringify(rework.rounds[0]))
  previous.nodes.forEach(n => {
    n.state = ['立项', '拆解', '施工'].includes(n.kind) ? 'done' : n.kind === '初审' ? 'rejected' : 'pending'
    n.version = 'v1'
    n.docs.forEach(d => { d.text = d.text.replaceAll('v2', 'v1') })
    if (n.verification) n.verification.version = 'v1'
  })
  previous.goal = '旧方案：全量拼接（已被封驳，保留负证据）'
  rework.rounds[0].n = 2
  rework.rounds[0].goal = '改为分批写入，补齐十万行导出验证'
  rework.rounds[0].nodes.slice(2).forEach(n => {
    n.version = 'v2'
    n.docs.filter(d => d.type === '回奏').forEach(d => { d.text = d.text.replaceAll('v1', 'v2') })
    if (n.verification) n.verification.version = 'v2'
  })
  rework.rounds.unshift(previous)
  tasks.filter(t => ['L', 'XL'].includes(t.tier)).forEach(t => {
    t.rounds.forEach(round => {
      const original = round.nodes
      const make = (id, kind, role, done) => ({
        ...JSON.parse(JSON.stringify(original[0])), id, kind, role, state: done ? 'done' : 'pending',
        docs: [{ type: '回奏', from: role, at: '16:24', text: `${kind}：按本单实际需要处理；此记录仅为原型模拟。` }], artifacts: [], verification: null
      })
      const construction = original.find(n => n.kind === '施工')
      const finish = original.find(n => n.kind === '收口')
      const before = [make('N-env', '备环境', '户部尚书', construction.state !== 'pending')]
      if (t.tier === 'XL') before.unshift(make('N-plan', '前置评审', '门下侍中', construction.state !== 'pending'))
      original.splice(original.indexOf(construction), 0, ...before)
      const after = [make('N-deploy', '部署', '兵部尚书', finish.state === 'done'), make('N-doc', '文档', '礼部尚书', finish.state === 'done')]
      if (t.tier === 'XL') after.push(make('N-audit', '审计', '太史令', finish.state === 'done'))
      original.splice(original.indexOf(finish) + 1, 0, ...after)
    })
  })
  tasks.filter(t => t.status === 'stopped').forEach(t => {
    t.rounds.at(-1).nodes.forEach(n => { if (['pending', 'running', 'blocked'].includes(n.state) && (n.state === 'running' || n.id === t.stop.node)) n.state = 'blocked' })
  })
  const documentTask = tasks[2]
  documentTask.range = 'README.md · docs/install-macos.md'
  documentTask.rounds[0].nodes.forEach(n => {
    n.docs = [{ type: '诏令', from: '中书令', at: '16:24', text: '目标：完善 macOS 安装说明。范围：README.md、docs/install-macos.md；验证：核对参数化路径和安装命令；禁止：声称真机已验证。' }]
    n.artifacts = [{ name: 'docs/install-macos.md', type: 'file', summary: '正文缺失', content: '当前只有文件路径，尚无可读取正文。\n必须补齐快照后才能评审，不能凭回奏放行。' }]
    n.verification = null
  })
  const straight = tasks.find(t => t.tier === '直答')
  straight.acceptance = [{ id: 'A1', text: '清楚解释两个概念及其完成条件', state: 'pass', evidence: 'N1' }]
  straight.rounds[0].nodes = [{ ...straight.rounds[0].nodes[0], kind: '承办', docs: [{ type: '回奏', from: '中书令', at: '15:48', text: straight.delivery }], artifacts: [], verification: null }]
  const audit = [
    { at: '16:29:12', actor: '系统', action: '开始初审', task: 'TASK-028', detail: '审查对象 v1，施工正文与验证记录已交接' },
    { at: '16:28:41', actor: '工部尚书', action: '封驳重做', task: 'TASK-027', detail: '读取最新诏令、清单状态及刑部封驳原文，生成 v2' },
    { at: '16:27:08', actor: '系统', action: '缺证据停机', task: 'TASK-026', detail: '不可凭新增文档路径放行；等待补足文件正文' },
    { at: '16:26:32', actor: '系统', action: '重启待核', task: 'TASK-025', detail: '持久 running 与真实会话状态待核，未重复派发' },
    { at: '16:24:05', actor: '中书令', action: '交付', task: 'TASK-024', detail: '最终版本 v1，验收 A1/A2/A3 通过，报告已保存' },
    { at: '16:20:47', actor: '系统', action: '等待范围锁', task: 'TASK-023', detail: '同目录跨任务串行，保留前置任务关联' },
    { at: '16:18:02', actor: '中书令', action: '直答交付', task: 'TASK-022', detail: '回答已保存，未依赖子会话' },
    { at: '16:15:44', actor: '系统', action: '断路器停机', task: 'TASK-021', detail: '第三次封驳后停止，禁止第四次原方案修补' }
  ]
  function contextFor(t, round, node, source = 'dispatch') {
    return {
      source, at: source === 'seed' ? '示例时点' : new Date().toLocaleTimeString('zh-CN', { hour12: false }),
      requirement: t.requirement, goal: round.goal, cwd: t.cwd, range: t.range,
      acceptance: JSON.parse(JSON.stringify(t.acceptance)),
      orders: node.docs.filter(d => d.type === '诏令'),
      dependencies: round.nodes.slice(0, round.nodes.indexOf(node)).filter(n => n.state === 'done').map(n => ({
        id: n.id, kind: n.kind, round: round.n, attempt: n.latestAttempt || null, version: n.version,
        result: n.output || n.docs.find(d => d.type === '回奏')?.text || '已办结，尚无回奏正文',
        artifacts: JSON.parse(JSON.stringify(n.artifacts))
      })),
      rejections: round.nodes.flatMap(n => n.docs.filter(d => d.type === '封驳')),
      stop: t.stop ? { ...t.stop } : null
    }
  }
  tasks.forEach(t => t.rounds.forEach(round => round.nodes.forEach(node => {
    node.events = []
    if (node.state === 'pending') return
    node.input = contextFor(t, round, node, 'seed')
    node.events.push({ at: node.start, actor: node.kind === '立项' ? '中书令' : '尚书令', action: '派发（示例）', detail: `${NPCStatus.get('node', 'pending').label} → ${NPCStatus.get('node', 'running').label} · ${node.version}；仅为模拟流转记录`, version: node.version })
    if (node.state === 'done') node.output = node.docs.find(d => d.type === '回奏')?.text || `${node.kind}已办结（模拟），回奏待补。`
    if (node.state === 'rejected') node.output = round.nodes.flatMap(n => n.docs).find(d => d.type === '封驳')?.text || '本轮方案已封驳（模拟），详细意见尚未保存。'
    if (['done', 'blocked', 'rejected'].includes(node.state)) node.events.push({
      at: node.end === '—' ? t.updated : node.end, actor: node.role,
      action: { done: '办结（示例）', blocked: '停办（示例）', rejected: '封驳（示例）' }[node.state],
      detail: node.state === 'blocked' ? t.stop?.reason || '等待前置' : node.state === 'rejected' ? '旧方案被驳，负证据保留于本轮' : `${NPCStatus.get('node', 'running').label} → ${NPCStatus.get('node', 'done').label} · ${node.version}`,
      version: node.version
    })
  })))
  tasks.forEach(t => NPCRecords.seed(t))
  const now = Date.now()
  const ago = minutes => new Date(now - minutes * 60000).toISOString()
  const courtRoster = [
    ['zhongshu', '中书令', '📜', '正一品 · 中书省', '#b23a2f', '总揽机务，拟旨定策', '持重寡言，先算后断'],
    ['menxia', '侍中', '🔍', '正一品 · 门下省', '#2f6f8f', '审驳诏令，封还失当', '苛刻较真，只认证据'],
    ['shangshu', '尚书令', '📮', '正一品 · 尚书省', '#7a5aa8', '统摄六部，督促进度', '务实，善分派'],
    ['libu', '礼部尚书', '📝', '正二品 · 礼部', '#3f8a5c', '典章仪注，文教外交', '温吞，重体例'],
    ['hubu', '户部尚书', '💰', '正二品 · 户部', '#a8791f', '钱粮户口，度支盈亏', '精算，惜费'],
    ['bingbu', '兵部尚书', '⚔️', '正二品 · 兵部', '#8f3f4f', '军务边备，调兵勘合', '直率，重实效'],
    ['taizi', '太子', '🤴', '储君', '#e8a040', '消息分拣，提炼需求，巡视各部', '干脆利落，锐意进取'],
    ['xingbu', '刑部尚书', '⚖️', '正二品 · 刑部', '#ff5270', '质量保障，独立核验', '严明公正，重视证据'],
    ['gongbu', '工部尚书', '🔧', '正二品 · 工部', '#6a9eff', '工程实现，架构设计', '务实，重实现细节'],
    ['libu_hr', '吏部尚书', '👔', '正二品 · 吏部', '#a07aff', '人事管理，能力评估', '知人善任，重协作'],
    ['taishi', '太史令', '🔭', '外协 · 经验沉淀', '#a8791f', '记录经验及适用条件', '审慎求实，重传承'],
    ['yushi', '御史台', '🛡️', '外协 · 独立稽核', '#8f3f4f', '稽核越权与质量门缺口', '刚直严谨，重边界'],
    ['hanlin', '翰林学士', '🖋️', '外协 · 规划支持', '#3f8a5c', '研究查证，体系规划', '博闻审慎，重出处']
  ].map(([id, name, emoji, role, color, duty, personality]) => ({ id, name, emoji, role, color, duty, personality }))
  const court = {
    roster: courtRoster,
    positions: Object.fromEntries(courtRoster.map((o, index) => [o.id, { left: index % 2 ? 86 : 14, top: index * 10 }])),
    defaults: ['zhongshu', 'menxia', 'shangshu', 'hubu'],
    maxRounds: 4,
    maxSessions: 12,
    topics: [
      { title: '北境烽燧增修', prompt: '北境烽燧年久失修，兵部请拨银增修，户部称库银不足。' },
      { title: '漕运亏空追补', prompt: '今岁漕粮短少三成，请议追补与问责。' },
      { title: '六部扩编', prompt: '政务日繁，是否增设员外郎，请议编制与俸禄。' }
    ],
    fate: ['八百里加急自北境入京，言烽燧失修。', '钦天监奏：今夜有彗星犯紫微。', '户部急报：库银只够两月。'],
    session: {
      id: 'COURT-2', topic: { title: '北境烽燧增修', prompt: '北境烽燧年久失修，兵部请拨银增修，户部称库银不足。' },
      officials: ['zhongshu', 'menxia', 'shangshu', 'hubu'], round: 1, cursor: 3, maxRounds: 2, phase: 'running',
      statements: [
        { at: ago(18), officialId: 'zhongshu', name: '中书令', emoji: '📜', role: '正一品 · 中书省', round: 1, text: '此事当先核边饷实数，再定增修次序，不宜先拨银后核账。', mode: 'llm' },
        { at: ago(14), officialId: 'menxia', name: '侍中', emoji: '🔍', role: '正一品 · 门下省', round: 1, text: '臣附议，并请兵部具三年修缮细目，否则无从复核。', mode: 'llm' },
        { at: ago(9), officialId: 'shangshu', name: '尚书令', emoji: '📮', role: '正一品 · 尚书省', round: 1, text: '细目由兵部主稿，户部同核，五日内呈。', mode: 'sim', error: '模型不可用，已降级为拟对' }
      ],
      emperorNotes: [{ at: ago(7), text: '边事不可缓，五日内具奏。' }],
      summary: null, mode: 'llm', createdAt: ago(20), concludedAt: null
    },
    sessions: [{
      id: 'COURT-1', topic: { title: '漕运亏空追补', prompt: '今岁漕粮短少三成，请议追补与问责。' }, officials: ['zhongshu', 'menxia'],
      round: 1, cursor: 2, maxRounds: 1, phase: 'concluded', statements: [], emperorNotes: [], mode: 'llm',
      summary: { text: '门下省归拢：先查仓吏，再议追赔，限一月具奏。', mode: 'llm' }, createdAt: ago(96), concludedAt: ago(90)
    }]
  }
  const morning = {
    status: 'partial', generatedAt: ago(42), ageSec: 42 * 60, stale: false, refreshMinutes: 120,
    stats: { total: 6, ok: 3, failed: 1, byCat: { politics: 2, military: 2, economy: 1, ai: 1 } },
    categories: [
      { id: 'politics', name: '政治', emoji: '🏛️', count: 2 },
      { id: 'military', name: '军事', emoji: '⚔️', count: 2 },
      { id: 'economy', name: '经济', emoji: '💹', count: 1 },
      { id: 'ai', name: 'AI大模型', emoji: '🤖', count: 1 }
    ],
    cats: [
      { id: 'politics', name: '政治', emoji: '🏛️' },
      { id: 'military', name: '军事', emoji: '⚔️' },
      { id: 'economy', name: '经济', emoji: '💹' },
      { id: 'ai', name: 'AI大模型', emoji: '🤖' }
    ],
    items: [
      { title: '北方多地启动供暖保障，管网检修提前完成', link: 'https://example.com/a', summary: '多地提前检修管网，保障居民供暖。', source: '新华网·时政', cat: 'politics', publishedAt: ago(70) },
      { title: '沿海某市发布海上风电新增规划', link: 'https://example.com/b', summary: '新增装机与配套送出工程同步推进。', source: '人民网·时政', cat: 'politics', publishedAt: ago(120) },
      { title: '海军某部组织远海联合演练', link: 'https://example.com/c', summary: '演练覆盖防空、反潜与补给科目。', source: '中国军网·要闻', cat: 'military', publishedAt: ago(150) },
      { title: '新型无人机完成高原环境测试', link: '', summary: '测试涵盖低温启动与续航。', source: '中国军网·要闻', cat: 'military', publishedAt: ago(210) },
      { title: '国产开源推理框架发布新版本，显存占用下降三成', link: 'https://example.com/d', summary: '新版本支持长上下文连续批处理。', source: '量子位', cat: 'ai', publishedAt: ago(240) },
      { title: '制造业采购经理指数连续两月回升', link: 'https://example.com/e', summary: '新订单与生产指数同步改善。', source: 'IT之家', cat: 'economy', publishedAt: ago(300) }
    ],
    sources: [
      { name: '新华网·时政', url: 'https://example.com/rss/xinhua', cat: 'politics', ok: true, count: 1, format: 'rss', ms: 320, error: '', at: ago(42) },
      { name: '人民网·时政', url: 'https://example.com/rss/people', cat: 'politics', ok: true, count: 1, format: 'rss', ms: 410, error: '', at: ago(42) },
      { name: '中国军网·要闻', url: 'https://example.com/rss/81', cat: 'military', ok: true, count: 2, format: 'rss', ms: 560, error: '', at: ago(42) },
      { name: '开源中国·资讯', url: 'https://example.com/rss/oschina', cat: 'economy', ok: false, count: 0, format: '', ms: 8000, error: '超时（8000ms）', at: ago(42) }
    ],
    legacy: [{ name: '参考消息', url: 'https://example.com/legacy/ckxx', cat: 'politics', ok: false, note: 'RSS 已下线（404）' }]
  }
  window.NPCMock = { roles, tasks, projects, audit, nodesFor, contextFor, court, morning, settings: { cwd: '~/workspace/shop-console', agents: true, model: true, isolation: 'isolated', autoCommit: false, theme: 'dark' } }
})()
