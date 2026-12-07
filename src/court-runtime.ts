import { randomUUID } from 'node:crypto'
import type { Store } from './store.ts'
import { rolePrompt, type RoleConfig } from './role-config.ts'
import {
  COURT_ROSTER, appendStatement, buildPrompt, buildSummaryPrompt, concludeCourt,
  createCourtSession, nextSpeaker, sayByEmperor, simulateStatement,
  type CourtSession, type CourtOfficial,
} from './court.ts'

const roleIds: Record<string, string> = {
  zhongshu: '中书令', menxia: '门下侍中', shangshu: '尚书令', libu_hr: '吏部尚书',
  hubu: '户部尚书', libu: '礼部尚书', bingbu: '兵部尚书', xingbu: '刑部尚书',
  gongbu: '工部尚书', taishi: '太史令', yushi: '御史台', hanlin: '翰林学士',
}
export interface CourtRequest {
  sourceSessionId: string
  system: string
  prompt: string
  maxTokens: number
  signal: AbortSignal
  config?: RoleConfig
}
interface Active {
  courtId: string
  controller: AbortController
  job: Promise<void>
}
/** 后台与手动调用共享在途身份；取消确认以原调用实际结束为准。 */
export class CourtRuntime {
  private active = new Map<string, Active>()
  private closed = false
  private speak: (request: CourtRequest) => Promise<string>
  private store: Store
  constructor(store: Store, speak: (request: CourtRequest) => Promise<string>) {
    this.store = store
    this.speak = speak
    for (const session of store.courtRead().sessions) {
      if (!session.execution || !['running', 'cancelling', 'interrupted'].includes(session.execution.status)) continue
      if (session.execution.status === 'interrupted' && session.execution.callId) continue
      this.update(session.sessionId!, session.id, current => {
        current.execution = { ...current.execution!, automatic: false,
          status: current.execution?.callId ? 'interrupted' : 'idle',
          error: current.execution?.callId ? '宿主已中断，原模型调用结束未确认，禁止重复派发' : '后台议事已中断，可显式续议' }
      })
    }
  }
  get(source: string, id?: string): CourtSession {
    const owned = this.store.courtRead().sessions.filter(s => s.sessionId === source)
    const session = id === undefined ? owned.at(-1) : owned.find(s => s.id === id)
    if (!source || !session) throw new Error('朝议场次不存在或不归属当前来源会话')
    return session
  }
  roster(source: string): CourtOfficial[] {
    return COURT_ROSTER.map(official => {
      const id = roleIds[official.id]
      if (!id) return { ...official }
      const config = this.store.roleRead(source, id)
      return { ...official, name: config.name,
        duty: `${config.duty}。${config.description}`, config }
    })
  }
  private update(source: string, id: string, change: (session: CourtSession) => void) {
    const before = this.get(source, id)
    const session = structuredClone(before)
    change(session)
    this.store.courtSaveSession(session, before)
    return session
  }
  private available(source: string, id?: string) {
    if (this.closed) throw new Error('宿主正在关闭')
    if (this.active.has(source)) throw new Error('朝议正在奏对，原在途调用须先确认结束')
    if (id && this.get(source, id).execution?.status === 'interrupted') throw new Error('朝议中断，原模型调用结束未确认')
  }
  start(source: string, input: { title?: unknown; prompt?: unknown; officials?: unknown; maxRounds?: unknown }) {
    this.available(source)
    const state = this.store.courtRead()
    // 中断场次保留未知调用身份，不重派、不伪造散朝；新场次有独立身份。
    // 本 runtime 的活跃调用仍由 available 阻挡，不能借另开一议绕过停步确认。
    if (state.sessions.some(s => s.sessionId === source && s.phase !== 'concluded'
      && s.execution?.status !== 'interrupted')) throw new Error('当前会话已有朝议，请先散朝')
    const session = createCourtSession(state, { ...input, sessionId: source })
    session.roster = this.roster(source)
    session.execution = { status: 'idle', automatic: false }
    this.store.courtWrite(state)
    return session
  }
  say(source: string, id: string, text: unknown) {
    if (this.closed) throw new Error('宿主正在关闭')
    if (this.get(source, id).execution?.status === 'interrupted') throw new Error('中断朝议仅保留查阅，请另开一议')
    return this.update(source, id, session => { sayByEmperor(session, text) })
  }
  auto(source: string, id: string) {
    this.launch(source, id, 'advance', true)
    return this.get(source, id)
  }
  async advance(source: string, id: string) { await this.launch(source, id, 'advance', false) }
  async conclude(source: string, id: string) { await this.launch(source, id, 'conclude', false) }
  cancel(source: string, id: string) {
    this.get(source, id)
    const active = this.active.get(source)
    if (!active || active.courtId !== id) return false
    this.update(source, id, session => {
      session.execution = { ...session.execution!, status: 'cancelling', automatic: false }
    })
    active.controller.abort(new Error('本场朝议在途调用已取消'))
    return true
  }
  private launch(source: string, id: string, operation: 'advance' | 'conclude', automatic: boolean): Promise<void> {
    this.available(source, id)
    const session = this.get(source, id)
    if (operation === 'advance' && !nextSpeaker(session)) throw new Error('本场奏对已毕或已散朝')
    if (session.phase === 'concluded') throw new Error('这场朝议已经散了')
    const controller = new AbortController()
    const runId = randomUUID()
    this.update(source, id, current => { current.execution = { status: 'running', automatic, operation, runId } })
    const entry: Active = { courtId: id, controller, job: Promise.resolve() }
    this.active.set(source, entry)
    // 下一微任务开工，使自动命令立即返回，脱离页面生命周期。
    entry.job = Promise.resolve().then(async () => {
      try {
        do {
          controller.signal.throwIfAborted()
          await this.step(source, id, operation, controller.signal)
        } while (automatic && this.get(source, id).phase === 'running')
      } catch (error) {
        if (!this.closed && this.get(source, id).execution?.runId === runId) this.update(source, id, current => {
            current.execution = { ...current.execution!, error: String(error) }
        })
        throw error
      } finally {
        try {
          if (!this.closed && this.get(source, id).execution?.runId === runId) this.update(source, id, current => {
            current.execution = { status: 'idle', automatic: false,
              ...(current.execution?.error ? { error: current.execution.error } : {}) }
          })
        } finally { if (this.active.get(source) === entry) this.active.delete(source) }
      }
    })
    // 自动任务与取消后的调用仍由原作业跟踪结束，不产生未处理拒绝。
    void entry.job.catch(() => {})
    if (automatic) return entry.job
    // 手动命令可立即响应取消；互斥与持久状态仍留给原 job 实际结算。
    return new Promise<void>((resolve, reject) => {
      const abort = () => reject(controller.signal.reason)
      controller.signal.addEventListener('abort', abort, { once: true })
      void entry.job.then(resolve, reject).finally(() => controller.signal.removeEventListener('abort', abort))
    })
  }
  private async step(source: string, id: string, operation: 'advance' | 'conclude', signal: AbortSignal) {
    signal.throwIfAborted()
    const callId = randomUUID()
    const session = this.update(source, id, current => {
      current.execution = { ...current.execution!, callId, operation }
    })
    const speaker = nextSpeaker(session)
    const official = operation === 'advance' ? speaker!.official
      : session.roster?.find(o => o.id === 'menxia')
    let text = ''
    let error: string | undefined
    try {
      text = await this.speak({
        sourceSessionId: source, signal, config: official?.config,
        system: (official?.config ? rolePrompt(official.config, 'court') + '\n' : '') + (operation === 'advance'
          ? '你是古代朝廷中的一位官员，正在金殿上向皇帝奏对。只输出奏对本身，不加标题、不解释。'
          : `你是${official?.name ?? '门下侍中'}，负责在散朝后归拢各官奏对。只写纪要正文，不加标题。`),
        prompt: operation === 'advance' ? buildPrompt(session, speaker!.official)
          : buildSummaryPrompt(session),
        maxTokens: operation === 'advance' ? 400 : 600,
      })
    } catch (e) { signal.throwIfAborted(); error = String(e) }
    signal.throwIfAborted()
    if (this.closed) throw new Error('宿主已关闭')
    this.update(source, id, current => {
      const content = ({ execution: _execution, emperorNotes: _notes, ...body }: CourtSession) => JSON.stringify(body)
      if (current.execution?.callId !== callId || current.execution.runId !== session.execution?.runId
        || content(current) !== content(session)) {
        throw new Error('朝议在途身份或成果版本冲突')
      }
      if (operation === 'advance') appendStatement(current, {
        officialId: speaker!.official.id, text: text || simulateStatement(session, speaker!.official),
        mode: text ? 'llm' : 'sim', ...(error ? { error } : {}),
      })
      else concludeCourt(current, { summary: text, mode: text ? 'llm' : 'local' })
      current.execution = { status: 'running', automatic: current.execution.automatic, operation,
        runId: current.execution.runId }
    })
  }
  close() {
    if (this.closed) return
    for (const [source, entry] of this.active) {
      this.update(source, entry.courtId, current => {
        current.execution = { ...current.execution!, status: 'interrupted', automatic: false,
          error: '宿主关闭，原模型调用结束未确认' }
      })
      entry.controller.abort(new Error('宿主关闭'))
    }
    this.closed = true
  }
}
