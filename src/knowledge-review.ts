import type { Store } from './store.ts'
import type { KnowledgeOptions } from './knowledge.ts'

export function savedKnowledgeReview(store: Store): NonNullable<KnowledgeOptions['resolveSpecialistReview']> {
  return (request, subject) => {
    const task = store.get(subject.body.source.taskId)
    const attempt = task.attempts.find(a => a.id === request.attemptId)
    if (!attempt || attempt.role !== 'knowledge' || attempt.state !== 'settled' || attempt.error
      || attempt.stopReason !== 'completed' || attempt.termination !== 'confirmed' || !attempt.endAt
      || !attempt.childId || !attempt.messageId || !task.rootId || attempt.childId === task.rootId
      || attempt.resultVersion !== `knowledge:${subject.candidateId}:${subject.bodyHash}`
      || !attempt.input.includes(JSON.stringify(subject))
      || task.attempts.some(a => a.id !== attempt.id && a.childId === attempt.childId)) return
    const result = attempt.structured as { candidateId?: string; bodyHash?: string; verdict?: unknown; reason?: unknown; evidence?: unknown }
    if (!result || result.candidateId !== subject.candidateId || result.bodyHash !== subject.bodyHash
      || !['pass', 'reject'].includes(String(result.verdict)) || typeof result.reason !== 'string' || !result.reason.trim()
      || !Array.isArray(result.evidence) || !result.evidence.length || result.evidence.some(e => typeof e !== 'string' || !e.trim())) return
    return { candidateId: subject.candidateId, bodyHash: subject.bodyHash, attemptId: attempt.id,
      purpose: 'knowledge-candidate-review', role: 'knowledge', source: { ...subject.body.source },
      scope: subject.body.scope, rootId: task.rootId, childId: attempt.childId, messageId: attempt.messageId,
      independentOf: [subject.body.submittedBy, ...task.attempts.filter(a => a.id !== attempt.id && a.childId).map(a => a.childId!)],
      completedAt: attempt.endAt, reviewerId: attempt.childId, verdict: result.verdict as 'pass' | 'reject',
      reason: result.reason, evidence: result.evidence as string[] }
  }
}
