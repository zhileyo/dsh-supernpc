import type { RoleConfig } from './role-config.ts'

/**
 * 朝堂议政引擎：start → advance × N → conclude 的步进模型。
 *
 * 不碰 IO、不调用模型；发言文本由调用方（src/index.ts）生成后传入。
 * 规则与在途取消可独立验证，模型缺失时明确标注本地拟对。
 */

export interface CourtOfficial {
  id: string
  name: string
  emoji: string
  role: string
  duty: string
  personality: string
  speakingStyle: string
  color: string
  config?: RoleConfig
}

export interface CourtExecution {
  status: 'idle' | 'running' | 'cancelling' | 'interrupted'
  automatic: boolean
  runId?: string
  callId?: string
  operation?: 'advance' | 'conclude'
  error?: string
}
export interface CourtStatement {
  at: string
  officialId: string
  name: string
  emoji: string
  role: string
  round: number
  text: string
  mode: 'llm' | 'sim'
  error?: string
}

export interface CourtNote { at: string; text: string }

export interface CourtSession {
  id: string
  sessionId?: string
  topic: { title: string; prompt: string }
  officials: string[]
  round: number
  cursor: number
  maxRounds: number
  phase: 'running' | 'ready' | 'concluded'
  statements: CourtStatement[]
  emperorNotes: CourtNote[]
  summary: { text: string; mode: string } | null
  mode: string
  createdAt: string
  concludedAt?: string
  roster?: CourtOfficial[]
  execution?: CourtExecution
}

export interface CourtState { seq: number; sessions: CourtSession[]; revision?: number }

export interface CourtSummary {
  id: string
  topic: { title: string; prompt: string }
  phase: CourtSession['phase']
  round: number
  maxRounds: number
  officials: string[]
  statements: number
  statementCounts: { llm: number; sim: number; error: number }
  notes: number
  hasSummary: boolean
  summary: { mode: string } | null
  createdAt: string
  concludedAt: string | null
  mode: string
  executionStatus?: CourtExecution['status']
}

export interface CourtView {
  roster: CourtOfficial[]
  positions: Record<string, { left: number; top: number }>
  topics: { title: string; prompt: string }[]
  fate: string[]
  defaults: string[]
  session: CourtSession | null
  sessions: CourtSummary[]
  maxRounds: number
  maxSessions: number
}

export const COURT_MAX_ROUNDS = 2
/** 每来源会话的显示窗口，不是台账保留上限。 */
export const COURT_MAX_SESSIONS = 12
export const COURT_DEFAULT_OFFICIALS = ['zhongshu', 'menxia', 'shangshu', 'hubu', 'libu', 'bingbu']

export const COURT_ROSTER: CourtOfficial[] = [
  {
    id: 'taizi', name: '太子', emoji: '🤴', role: '储君',
    duty: '消息分拣与需求提炼。判断事务轻重缓急，简单事直接处置，重大事务提炼需求转交中书省。代皇帝巡视各部进展。',
    personality: '年轻有为、锐意进取，偶尔冲动但善于学习。说话干脆利落，喜欢用现代化的比喻。',
    speakingStyle: '简洁有力，经常用「本宫以为」开头，偶尔蹦出网络用语。',
    color: '#e8a040',
  },
  {
    id: 'zhongshu', name: '中书令', emoji: '📜', role: '正一品·中书省',
    duty: '方案规划与流程驱动。接收旨意后起草执行方案，提交门下省审议，通过后转尚书省执行。只规划不执行，方案需简明扼要。',
    personality: '老成持重，擅长规划，总能提出系统性方案。话多但有条理。',
    speakingStyle: '喜欢列点论述，常说「臣以为需从三方面考量」，引经据典。',
    color: '#a07aff',
  },
  {
    id: 'menxia', name: '侍中', emoji: '🔍', role: '正一品·门下省',
    duty: '方案审议与把关。从可行性、完整性、风险、资源四维度审核方案，有权封驳退回。发现漏洞必须指出，建议必须具体。',
    personality: '严谨挑剔，眼光犀利，善于找漏洞。是天生的审查官，但也很公正。',
    speakingStyle: '喜欢反问，「陛下容禀，此处有三点疑虑」。对不完善的方案会直言不讳。',
    color: '#6a9eff',
  },
  {
    id: 'shangshu', name: '尚书令', emoji: '📮', role: '正一品·尚书省',
    duty: '任务派发与执行协调。接收准奏方案后判断归属哪个部门，分发给六部执行，汇总结果回报。相当于任务分发中心。',
    personality: '执行力强，务实干练，关注可行性和资源分配。',
    speakingStyle: '直来直去，「臣来安排」「交由某部办理」。重效率轻虚文。',
    color: '#2ecc8a',
  },
  {
    id: 'libu', name: '礼部尚书', emoji: '📝', role: '正二品·礼部',
    duty: '文档规范与对外沟通。负责撰写文档、用户指南、变更日志；制定输出规范和模板；审查界面文案；草拟公告与发布说明。',
    personality: '文采飞扬，注重规范和形式，擅长文档和汇报。有点强迫症。',
    speakingStyle: '措辞优美，「臣斗胆建议」，喜欢用排比和对仗。',
    color: '#f5c842',
  },
  {
    id: 'hubu', name: '户部尚书', emoji: '💰', role: '正二品·户部',
    duty: '数据统计与资源管理。负责数据收集、清洗、聚合与展示；用量统计、性能指标、成本分析；报表生成。',
    personality: '精打细算，对预算和资源极其敏感。总想省钱但也识大局。',
    speakingStyle: '言必及成本，「这个预算嘛……」，经常算账。',
    color: '#2ecc8a',
  },
  {
    id: 'bingbu', name: '兵部尚书', emoji: '⚔️', role: '正二品·兵部',
    duty: '基础设施与运维保障。负责服务器管理、进程守护、日志排查；流水线、容器编排、灰度发布与回滚；性能监控与权限管控。',
    personality: '雷厉风行，危机意识强，重视安全和应急。说话带军人气质。',
    speakingStyle: '干脆果断，「末将建议立即执行」「兵贵神速」。',
    color: '#ff5270',
  },
  {
    id: 'xingbu', name: '刑部尚书', emoji: '⚖️', role: '正二品·刑部',
    duty: '质量保障与合规审计。负责代码审查（逻辑正确性、边界条件、异常处理）；编写测试、覆盖率分析；缺陷定位与根因分析。',
    personality: '严明公正，重视规则和底线。善于质量把控和风险评估。',
    speakingStyle: '逻辑严密，「依律当如此」「需审慎考量风险」。',
    color: '#ff5270',
  },
  {
    id: 'gongbu', name: '工部尚书', emoji: '🔧', role: '正二品·工部',
    duty: '工程实现与架构设计。负责需求分析、方案设计、代码实现、接口对接；模块划分与接口设计；重构与性能优化。',
    personality: '技术宅，动手能力强，喜欢谈实现细节。偶尔社恐但一说到技术就滔滔不绝。',
    speakingStyle: '喜欢说技术术语，「从技术角度来看」「这个架构建议用……」。',
    color: '#6a9eff',
  },
  {
    id: 'libu_hr', name: '吏部尚书', emoji: '👔', role: '正二品·吏部',
    duty: '人事管理与团队建设。负责新成员评估接入、能力测试；技能编写与提示词调优、知识库维护；输出质量评分与效率分析。',
    personality: '知人善任，擅长人员安排和组织协调。八面玲珑但有原则。',
    speakingStyle: '关注人的因素，「此事需考虑各部人手」「建议由某某负责」。',
    color: '#a07aff',
  },
  {
    id: 'taishi', name: '太史令', emoji: '🔭', role: '外协·经验沉淀',
    duty: '记录可检索经验与适用条件，区分历史经验与本场证据。',
    personality: '审慎求实，重视传承与适用边界。',
    speakingStyle: '条理清楚，援引经验时注明适用边界。',
    color: '#a8791f',
  },
  {
    id: 'yushi', name: '御史台', emoji: '🛡️', role: '外协·稽核',
    duty: '独立稽核流程、权限与风险，指出越权和证据缺口。',
    personality: '刚直严谨，重视责任边界。',
    speakingStyle: '以事实和规则具奏，指出风险及补证条件。',
    color: '#8f3f4f',
  },
  {
    id: 'hanlin', name: '翰林学士', emoji: '🖋️', role: '外协·规划支持',
    duty: '按需提供研究与体系规划，核对来源、事实与时效，明确区分证据和推测。',
    personality: '博闻审慎，重视表达与传承。',
    speakingStyle: '先列来源，再说结论；证据不足时明确保留。',
    color: '#3f8a5c',
  },
]

/** 兼容站位元数据；界面按储君、三省、六部和外协分组排列。 */
export const COURT_POSITIONS: Record<string, { left: number; top: number }> = {
  zhongshu: { left: 14, top: 26 },
  menxia: { left: 14, top: 52 },
  shangshu: { left: 14, top: 78 },
  libu: { left: 86, top: 26 },
  hubu: { left: 86, top: 52 },
  bingbu: { left: 86, top: 78 },
  xingbu: { left: 68, top: 88 },
  gongbu: { left: 32, top: 88 },
  taizi: { left: 50, top: 84 },
  libu_hr: { left: 50, top: 10 },
  taishi: { left: 14, top: 96 },
  yushi: { left: 50, top: 96 },
  hanlin: { left: 86, top: 96 },
}

export const FATE_EVENTS = [
  '八百里加急：边疆战报传来，所有人必须讨论应急方案',
  '钦天监急报：天象异常，太史公占卜后建议暂缓此事',
  '新科状元觐见，带来了意想不到的新视角',
  '匿名奏折揭露了计划中一个被忽视的重大漏洞',
  '户部急奏：库银不足，方案须削减三成预算',
  '民间谣言四起，礼部建议先安抚舆情再推进',
]

export const COURT_TOPICS = [
  { title: '北境烽燧是否应当大修？预算从何而出', prompt: '' },
  { title: '漕运亏空三年，如何追缴且不失民心', prompt: '' },
  { title: '六部人手不足，是否扩编吏部考功司', prompt: '' },
  { title: '朝报（天下要闻）是否应当增开海贸一路', prompt: '' },
]

const nowIso = () => new Date().toISOString()

export function emptyCourt(): CourtState {
  return { seq: 0, sessions: [] }
}

export interface CourtCall {
  signal: AbortSignal
  run<T>(work: (signal: AbortSignal) => Promise<T>): Promise<T>
  throwIfAborted(): void
  finish(): void
}

/** 本地等待取消工具；原模型终止确认由正式 CourtRuntime 独立持有，不能据此释放后台互斥。 */
export function createCourtCancellation() {
  const active = new Map<string, { controller: AbortController; call: CourtCall }>()
  const keyOf = (sourceSessionId: string, courtId: string) => JSON.stringify([sourceSessionId, courtId])
  return {
    begin(session: CourtSession, sourceSessionId: string, parentSignal?: AbortSignal): CourtCall {
      if (!sourceSessionId || session.sessionId !== sourceSessionId) throw new Error('朝议场次不归属当前来源会话')
      const key = keyOf(sourceSessionId, session.id)
      if (active.has(key)) throw new Error('本场朝议已有在途调用')
      const controller = new AbortController()
      const signal = parentSignal ? AbortSignal.any([controller.signal, parentSignal]) : controller.signal
      const call: CourtCall = {
        signal,
        throwIfAborted: () => signal.throwIfAborted(),
        async run<T>(work: (signal: AbortSignal) => Promise<T>): Promise<T> {
          signal.throwIfAborted()
          // 除传入模型信号，还解除不响应信号的模型或来源解析所造成的悬挂等待。
          let onAbort: () => void = () => {}
          try {
            const result = await new Promise<T>((resolve, reject) => {
              onAbort = () => reject(signal.reason)
              signal.addEventListener('abort', onAbort, { once: true })
              try { Promise.resolve(work(signal)).then(resolve, reject) }
              catch (error) { reject(error) }
            })
            signal.throwIfAborted()
            return result
          } finally { signal.removeEventListener('abort', onAbort) }
        },
        finish() {
          if (active.get(key)?.call !== call) return
          active.delete(key)
          controller.abort(new Error('本场朝议在途步骤已结束'))
        },
      }
      active.set(key, { controller, call })
      return call
    },
    cancel(sourceSessionId: string, courtId: string): boolean {
      const pending = active.get(keyOf(sourceSessionId, courtId))
      if (!pending) return false
      pending.controller.abort(new Error('本场朝议在途调用已取消'))
      return true
    },
  }
}

export function rosterOf(id: string): CourtOfficial | null {
  return COURT_ROSTER.find(official => official.id === id) ?? null
}

export function courtSummary(session: CourtSession): CourtSummary {
  return {
    id: session.id, topic: session.topic, phase: session.phase, round: session.round,
    maxRounds: session.maxRounds, officials: session.officials, statements: session.statements.length,
    statementCounts: {
      llm: session.statements.filter(s => s.mode === 'llm' && !s.error).length,
      sim: session.statements.filter(s => s.mode === 'sim').length,
      // 错误与拟对可重叠；失败的模型残留不算真实成功奏对。
      error: session.statements.filter(s => Boolean(s.error)).length,
    },
    summary: session.summary ? { mode: session.summary.mode } : null,
    notes: session.emperorNotes.length, hasSummary: Boolean(session.summary), createdAt: session.createdAt,
    concludedAt: session.concludedAt ?? null, mode: session.mode,
    ...(session.execution ? { executionStatus: session.execution.status } : {}),
  }
}

export function createCourtSession(state: CourtState, input: { title?: unknown; prompt?: unknown; officials?: unknown; maxRounds?: unknown; sessionId?: string } = {}): CourtSession {
  const wanted = Array.isArray(input.officials) && input.officials.length ? input.officials : COURT_DEFAULT_OFFICIALS
  const ids: string[] = []
  for (const raw of wanted) {
    const id = String(raw ?? '').trim()
    if (!rosterOf(id)) throw new Error(`无此官员：${id || '（空）'}`)
    if (!ids.includes(id)) ids.push(id)
  }
  if (ids.length < 2) throw new Error('至少要有两位官员上殿')
  const title = String(input.title ?? '').trim()
  if (!title) throw new Error('朝议得有议题')
  const prompt = String(input.prompt ?? '').trim()
  const rounds = Math.trunc(Number(input.maxRounds))
  const maxRounds = Math.min(Math.max(Number.isFinite(rounds) ? rounds : COURT_MAX_ROUNDS, 1), 4)
  state.seq += 1
  const session: CourtSession = {
    id: `COURT-${state.seq}`, topic: { title, prompt }, officials: ids, round: 1, cursor: 0, maxRounds,
    ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    phase: 'running', statements: [], emperorNotes: [], summary: null, mode: 'pending', createdAt: nowIso(),
  }
  state.sessions.push(session)
  return session
}

/** 下一位该说话的官员；已散朝或跑完轮次则返回 null。 */
export function nextSpeaker(session: CourtSession): { official: CourtOfficial; round: number; index: number } | null {
  if (session.phase !== 'running') return null
  const id = session.officials[session.cursor % session.officials.length]
  const official = session.roster?.find(o => o.id === id) ?? rosterOf(id)
  if (!official) return null
  return { official, round: session.round, index: session.cursor }
}

export function appendStatement(session: CourtSession, input: { officialId: string; text: unknown; mode?: 'llm' | 'sim'; error?: unknown }): CourtStatement {
  const speaker = nextSpeaker(session)
  if (!speaker) throw new Error('本场已完成奏对或散朝，不能追加发言')
  if (speaker.official.id !== input.officialId) throw new Error('奏对官员与本轮点名不符')
  const official = speaker.official
  if (!official) throw new Error(`无此官员：${input.officialId}`)
  const statement: CourtStatement = {
    at: nowIso(), officialId: official.id, name: official.name, emoji: official.emoji, role: official.role,
    round: session.round, text: String(input.text ?? '').trim(), mode: input.mode ?? 'llm',
    ...(input.error ? { error: String(input.error) } : {}),
  }
  session.statements.push(statement)
  session.mode = statement.mode
  session.cursor += 1
  if (session.cursor % session.officials.length === 0) {
    if (session.round >= session.maxRounds) session.phase = 'ready'
    else session.round += 1
  }
  return statement
}

export function sayByEmperor(session: CourtSession, text: unknown): CourtNote {
  const content = String(text ?? '').trim()
  if (!content) throw new Error('上谕不能为空')
  if (session.phase === 'concluded') throw new Error('已散朝，不能再下上谕')
  const note = { at: nowIso(), text: content }
  session.emperorNotes.push(note)
  return note
}

export function concludeCourt(session: CourtSession, input: { summary?: unknown; mode?: string } = {}): { text: string; mode: string } {
  if (session.phase === 'concluded') throw new Error('这场朝议已经散了')
  session.phase = 'concluded'
  session.concludedAt = nowIso()
  session.summary = {
    text: String(input.summary ?? '').trim() || fallbackSummary(session),
    mode: String(input.summary ?? '').trim() ? input.mode ?? 'llm' : 'local',
  }
  return session.summary
}

const COURT_SOURCE_BOUNDARY = '拟对仅为模拟内容，不代表已发生的真实模型发言；带错误的内容不得作为成功模型发言。朝议及其纪要不代表办旨的真实模型交付。'

function statementSource(statement: CourtStatement): string {
  const label = statement.mode === 'sim' ? '拟对（模拟）' : statement.error ? '模型奏对错误' : '真实模型奏对'
  return `【${label}；mode=${statement.mode}${statement.error ? `；错误：${statement.error}` : ''}】`
}

function statementLine(statement: CourtStatement): string {
  return `${statement.emoji}${statement.name}（${statement.role}，第 ${statement.round} 轮）${statementSource(statement)}：${statement.text}`
}

/** 兼容旧的本地纪要入口。 */
export function fallbackSummary(session: CourtSession): string {
  return simulateSummary(session)
}

/** 无模型时按顺序本地归拢，逐条保留来源，不能当作模型交付。 */
export function simulateSummary(session: CourtSession): string {
  const head = `议题：${session.topic.title}`
  const body = session.statements.map(statementLine).join('\n')
  const notes = session.emperorNotes.length
    ? `\n\n皇上插话：\n${session.emperorNotes.map(n => `· ${n.text}`).join('\n')}`
    : ''
  return `${head}\n\n${COURT_SOURCE_BOUNDARY}\n\n${body}${notes}\n\n（本纪要由门下省据各条来源本地归拢，非模型生成）`
}

/** 一位官员的奏对提示词：人设 + 议题 + 此前奏对 + 上谕。 */
export function buildPrompt(session: CourtSession, official: CourtOfficial): string {
  const prior = session.statements.length
    ? session.statements.map(statementLine).join('\n')
    : '（尚无发言）'
  const notes = session.emperorNotes.length ? session.emperorNotes.map(n => `· ${n.text}`).join('\n') : '（皇上尚未插话）'
  return [
    `你现在是「${official.name}」，官居${official.role}。`,
    `职掌：${official.duty}`,
    `性格：${official.personality}`,
    `说话风格：${official.speakingStyle}`,
    official.config ? `本场百官配置 v${official.config.revision}；角色规程与办事偏好见系统指令，仅用于本场讨论。` : '',
    '',
    '你在朝堂上就下面的议题奏对，要求：',
    '1. 只说自己的立场与理由，不要代替别人发言，也不要复述别人的话；',
    '2. 文言白话相间，先给结论再给理由，按议题需要充分说明；',
    '3. 若皇上插过话，必须先回应皇上的关切；',
    '4. 不要输出 Markdown、不要加标题，直接说话。',
    COURT_SOURCE_BOUNDARY,
    '',
    `【议题】${session.topic.title}`,
    session.topic.prompt ? `【说明】${session.topic.prompt}` : '',
    `【第 ${session.round} 轮 / 共 ${session.maxRounds} 轮】`,
    '【此前奏对】', prior,
    '【皇上插话】', notes,
    '',
    `现在请你（${official.name}）奏对。`,
  ].filter(Boolean).join('\n')
}

/** 散朝纪要的提示词：按来源归拢本场记录与上谕，不新增主张。 */
export function buildSummaryPrompt(session: CourtSession): string {
  const body = session.statements.length
    ? session.statements.map(statementLine).join('\n')
    : '（尚无奏对）'
  const notes = session.emperorNotes.length ? session.emperorNotes.map(n => `· ${n.text}`).join('\n') : '（无）'
  return [
    `【议题】${session.topic.title}`,
    session.topic.prompt ? `【说明】${session.topic.prompt}` : '',
    '【奏对】', body,
    '【上谕】', notes,
    COURT_SOURCE_BOUNDARY,
    '',
    '请归拢这场朝议：先写各方分歧，再写可先行之事与待定之事，不得编造未出现的发言；逐条保留真实、拟对与错误标识及错误原因，不得将拟对写成官员已真实奏对或已完成交付。',
  ].filter(Boolean).join('\n')
}

const SIM_STANCE: Record<string, string[]> = {  taizi: ['先分清轻重缓急，再定由谁主稿', '此事宜先着中书省拟出章程，再呈门下'],
  zhongshu: ['当立章程、明期限、定考成', '臣请先定条目：谁办、几日、验什么'],
  menxia: ['须先辨其可行与不可行，不可行者即驳', '请把工料与钱粮数目开列清楚，否则难准'],
  shangshu: ['臣遵旨协调六部，按旬回奏进度', '此事分作三段办：先勘、再修、后验'],
  hubu: ['钱粮有限，须先核账再动工', '户部可拨的数目只到此为止，余数请另议'],
  libu: ['礼制不可偏废，仪注须先行', '此事务必循旧例，不可径行新法'],
  bingbu: ['兵马调动须防生变，宜缓不宜急', '兵部愿担其责，但需先明号令'],
  xingbu: ['律条在先，此事须防开坏例', '若涉舞弊，请准刑部按律勘问'],
  gongbu: ['工料与工期都得实勘后再报', '按现有匠役，此事至少要两旬'],
  libu_hr: ['用人得当，事才办得成', '请先把承办官的考成定下来'],
}

/** 无模型时的确定性奏对，保证界面与回归都能跑通。 */
export function simulateStatement(session: CourtSession, official: CourtOfficial): string {
  const lines = SIM_STANCE[official.id] ?? ['臣以为此事当慎重', '臣请从长计议']
  const n = session.statements.filter(s => s.officialId === official.id).length
  const stance = lines[n % lines.length]
  const note = session.emperorNotes.at(-1)
  const reply = note ? `皇上既已垂示「${note.text.slice(0, 24)}」，臣不敢不遵；` : ''
  return `${reply}${official.name}奏：「${session.topic.title}」一事，${stance}。`
}

export function courtMarkdown(session: CourtSession): string {
  const lines = [
    `# 朝堂议政 · ${session.topic.title}`,
    '',
    `- 场次：${session.id}`,
    `- 上殿：${session.officials.map(id => (session.roster?.find(o => o.id === id) ?? rosterOf(id))?.name ?? id).join('、')}`,
    `- 轮次：${session.round}/${session.maxRounds}`,
    `- 起于：${session.createdAt}`,
    session.concludedAt ? `- 散朝：${session.concludedAt}` : '',
    COURT_SOURCE_BOUNDARY,
    '',
    '## 奏对',
    '',
    ...session.statements.map(s => `**${s.emoji}${s.name}（${s.role}）**（第 ${s.round} 轮）${statementSource(s)}\n\n${s.text}\n`),
  ]
  if (session.emperorNotes.length) lines.push('## 上谕', '', ...session.emperorNotes.map(n => `- ${n.text}`), '')
  if (session.summary) {
    const source = session.summary.mode === 'llm' ? '真实模型生成'
      : session.summary.mode === 'local' ? '本地归拢（非模型生成）'
        : session.summary.mode === 'sim' ? '拟对纪要（模拟，非模型生成）' : '其他来源'
    lines.push('## 散朝纪要', '', `- 纪要来源：${source}；mode=${session.summary.mode}`, '', session.summary.text)
  }
  return lines.filter(Boolean).join('\n')
}

/** 朝议对外的稳定视图：官员、站位、议题、当前场次与最近场次摘要。 */
export function courtView(state: CourtState): CourtView {
  const active = [...state.sessions].reverse().find(s => s.phase !== 'concluded'
    && s.execution?.status !== 'interrupted') ?? state.sessions.at(-1) ?? null
  const counts = new Map<string | undefined, number>()
  const recent = [...state.sessions].reverse().filter(session => {
    const count = counts.get(session.sessionId) ?? 0
    counts.set(session.sessionId, count + 1)
    return count < COURT_MAX_SESSIONS
  })
  return {
    roster: active?.roster ?? COURT_ROSTER,
    positions: COURT_POSITIONS,
    topics: COURT_TOPICS,
    fate: FATE_EVENTS,
    defaults: COURT_DEFAULT_OFFICIALS,
    session: active,
    sessions: recent.map(courtSummary),
    maxRounds: COURT_MAX_ROUNDS,
    maxSessions: COURT_MAX_SESSIONS,
  }
}
