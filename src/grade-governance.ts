import type { Grade, Task } from './domain.ts'

export interface GradeDecision { grade: Grade; reason: string; expectedRevision: number; sessionId: string }

/** 旧命令保留明确拒绝结果；品级仅可在受理时指定。 */
export function changeGrade(_task: Task, _decision: GradeDecision): never {
  throw new Error('品级只能在下旨时自定义，受理后不支持人工改级')
}
