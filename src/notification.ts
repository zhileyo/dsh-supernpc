import type { Context } from '@deepseek-ai/cordis'
import { freezeMessage, MessageId } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { Task } from './domain.ts'
import { Store } from './store.ts'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'dsh-supernpc-delivery': { kind: 'dsh-supernpc-delivery'; form: 'notice'; summary: string; key: string }
    'dsh-onenpc-delivery': { kind: 'dsh-onenpc-delivery'; form: 'notice'; summary: string; key: string }
  }
}
export type DeliveryNotifier = (task: Task, key: string) => Promise<string>

/** 持久键在来源会话中去重，刷盘确认后才标为已送达；已阅仍由用户操作确认。 */
export function harnessNotifier(ctx: Context): DeliveryNotifier {
  return async (task, key) => {
    const resolved = await ctx.sessionController.resolveAgent(task.sessionId as SessionId)
    if ('error' in resolved) throw new Error('来源会话不可恢复，交旨通知待重试')
    const session = resolved.agent.session
    const existing = session.snapshotEvents().find(event => event.type === 'user/message'
      && (event.data.source.kind === 'dsh-supernpc-delivery' || event.data.source.kind === 'dsh-onenpc-delivery')
      && event.data.source.key === key)
    const event = existing ?? session.append('user/message', freezeMessage({
      role: 'user', id: MessageId(key), source: { kind: 'dsh-supernpc-delivery', form: 'notice',
        summary: `交旨回奏：${task.text.slice(0, 90)}`, key },
      content: [{ type: 'text', text: task.delivery!.report }],
    }), { surfaceOp: 'append' })
    await ctx.parallel('session/flush', session)
    return `${session.id}:${event.seq}`
  }
}

export async function notifyDelivery(store: Store, id: string, send: DeliveryNotifier, now = Date.now()) {
  const task = store.get(id), notification = task.notification
  if (!task.delivery || notification?.state !== 'pending'
    || notification.nextAt && Date.parse(notification.nextAt) > now) return task
  try {
    const receipt = await send(task, notification.key)
    if (!receipt.trim()) throw new Error('通知缺少持久送达回执')
    const current = store.get(id)
    if (current.notification?.key !== notification.key || current.notification.state !== 'pending') return current
    return store.save({ ...current, notification: { ...current.notification, state: 'sent',
      attempts: (notification.attempts ?? 0) + 1, receipt, lastError: undefined, nextAt: undefined } }, 'delivery-notified', receipt)
  } catch (error) {
    const current = store.get(id)
    if (current.notification?.key !== notification.key || current.notification.state !== 'pending') return current
    const attempts = (notification.attempts ?? 0) + 1
    return store.save({ ...current, notification: { ...current.notification, attempts,
      lastError: error instanceof Error ? error.message : String(error),
      nextAt: new Date(now + Math.min(300_000, 1000 * 2 ** Math.min(attempts, 8))).toISOString() } }, 'delivery-notification-pending')
  }
}
