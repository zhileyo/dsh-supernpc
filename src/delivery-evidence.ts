import type { Artifact, DeliveryEvidence, Task } from './domain.ts'
import { flowPolicy } from './flow-policy.ts'

export function currentTaskReviews(task: Task, version: string) {
  return task.reviews.filter(r => r.version === version && (r.criteriaVersion ?? 1) === (task.criteriaVersion ?? 1)
    && (task.reviewFloor === undefined || task.attempts.findIndex(a => a.id === r.attemptId) >= task.reviewFloor))
}
/** 交旨与成效统计共用当前成果的最终合同；历史审方只供查阅。 */
export function taskDeliveryEvidence(task: Task, artifact: Artifact, report: string): DeliveryEvidence {
  const required = [...flowPolicy(task).reviews]
  const reviews = required.flatMap(role => currentTaskReviews(task, artifact.id).filter(r => r.role === role).slice(-1))
  return { checks: task.checks.filter(c => c.version === artifact.id && c.purpose === 'review'
    && c.isolation?.inputHash === artifact.hash && !c.interrupted), reviews, report, version: artifact.id, required,
    criteria: task.plan?.criteria, original: task.text, kind: task.plan?.kind, acceptance: task.plan?.acceptance,
    criteriaVersion: task.criteriaVersion ?? 1, checkSpecs: task.plan?.checks, observationSpecs: task.plan?.observations ?? [],
    observations: (task.observations ?? []).filter(o => o.version === artifact.id && reviews.some(r => r.attemptId === o.attemptId)),
    attempts: task.attempts, workerId: task.attempts.find(a => a.id === artifact.attemptId)?.childId }
}
