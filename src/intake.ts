import type { AttachmentEvidence, ResolveAttachments } from './attachments.ts'
import { officialRoles } from './role-config.ts'
import { parseRequestedGrade } from './domain.ts'
import type { Grade } from './domain.ts'

const roles = [...officialRoles.map(r => r.id), '工部', '刑部', '户部', '兵部', '礼部', '吏部']
export function parseIntake(line: string): { text: string; preferredRole?: string; requestedGrade?: Grade; plan?: import('./domain.ts').Plan; relatedTaskId?: string } | undefined {
  const match = line.trim().match(new RegExp(`^(?:/npc|@(npc|${roles.join('|')}))(?=\\s|$)\\s*([\\s\\S]*)$`))
  if (!match) return undefined
  let text = match[2].trim()
  let preferredRole = match[1] && match[1] !== 'npc' ? match[1] : undefined
  if (!preferredRole) {
    const first = text.split(/\s/)[0]
    if (roles.includes(first)) { preferredRole = first; text = text.slice(first.length).trim() }
  }
  let requestedGrade: Grade | undefined
  if (/^--grade(?:\s|$)/.test(text)) {
    const flag = text.match(/^--grade\s+(\S+)(?:\s+([\s\S]*))?$/)
    if (!flag) throw new Error('请指定下旨品级和旨意')
    requestedGrade = parseRequestedGrade(flag[1])
    text = (flag[2] ?? '').trim()
  }
  if (!text) throw new Error('请在召 NPC 后填写旨意')
  if (text.startsWith('--plan ')) {
    const payload = JSON.parse(text.slice(7)) as { text: string; plan: import('./domain.ts').Plan; relatedTaskId?: string; requestedGrade?: Grade }
    if (!payload || typeof payload.text !== 'string' || !payload.text.trim() || !payload.plan
      || payload.relatedTaskId !== undefined && typeof payload.relatedTaskId !== 'string') throw new Error('轻量计划需原始text与完整plan合同')
    const planGrade = parseRequestedGrade(payload.requestedGrade)
    if (requestedGrade && planGrade && requestedGrade !== planGrade) throw new Error('下旨品级重复且不一致')
    requestedGrade ??= planGrade
    return { text: payload.text.trim(), plan: payload.plan, ...(preferredRole ? { preferredRole } : {}),
      ...(requestedGrade ? { requestedGrade } : {}),
      ...(payload.relatedTaskId ? { relatedTaskId: payload.relatedTaskId } : {}) }
  }
  return { text, ...(preferredRole ? { preferredRole } : {}), ...(requestedGrade ? { requestedGrade } : {}) }
}
export interface Message { id: string; content: readonly { type: string; text?: string; attachment?: unknown }[]; source?: { kind: string } }
export type ResolvedIntake = NonNullable<ReturnType<typeof parseIntake>> & { attachments?: readonly AttachmentEvidence[] }
export async function consumeMentions<T extends Message>(messages: readonly T[], accept: (message: T, parsed: ResolvedIntake) => Promise<void>, resolveAttachments?: ResolveAttachments<T>): Promise<T[]> {
  const retained: T[] = []
  for (const message of messages) {
    const content = message.content.filter(c => c.type === 'text').map(c => c.text ?? '').join('\n')
    const parsed = message.source?.kind === 'user' ? parseIntake(content) : undefined
    if (!parsed) { retained.push(message); continue }
    let attachments: readonly AttachmentEvidence[] | undefined
    if (message.content.some(c => c.type !== 'text')) {
      if (!resolveAttachments) throw new Error('停办：附件只读取证能力未授权或不可用')
      attachments = await resolveAttachments(message)
      if (attachments.length !== message.content.filter(c => c.type !== 'text').length) throw new Error('停办：附件缺少完整取证证据')
    }
    await accept(message, { ...parsed, ...(attachments ? { attachments } : {}) })
  }
  return retained
}
