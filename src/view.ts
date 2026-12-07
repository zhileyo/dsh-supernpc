import { roleNames } from './domain.ts'
import type { Task, Role, Attempt } from './domain.ts'
import type { Event } from './store.ts'
import { planFingerprint } from './governance.ts'
import { flowPolicy } from './flow-policy.ts'

const kinds: Record<Role, string> = { plan: '立项', work: '施工', review: '初审', gate: '复审', answer: '承办',
  research: '查证', audit: '稽核', knowledge: '经验' }
const eventNames: Record<string, string> = {
  received: '受理', started: '奉旨开办', dispatched: '派发办差', planned: '诏令已定',
  settled: '办差办结', rejected: '封驳重做', stopped: '停办', resumed: '续办', delivered: '交旨',
  archive: '封存标记变更', 'stop-requested': '暂缓请求', 'cancel-requested': '撤旨',
  'attempt-error': '办差受阻', 'activation-accepted': '子会话受理', 'activation-output': '回奏留档',
  step: '办理步骤', 'root-reserved': '会话登记', artifact: '成果留档', verified: '实际验证',
  review: '独立评审', 'recovery-stopped': '重启待核', answer: '直答留档',
  'answer-review': '直答核验', phase: '办理阶段', progress: '分轮续办',
  proposal: '施工方案', regraded: '实际判级', 'work-completed': '施工完成',
  'workspace-reserved': '工作区登记', 'workspace-claimed': '工作区占有', 'workspace-released': '工作区释放',
  'workspace-release-error': '工作区释放待核', 'workspace-snapshot': '现场留档',
  'write-intended': '写入登记', 'write-completed': '写入落盘', 'write-error': '写入待核',
  'root-ready': '执行根就绪', 'root-unknown': '执行根待核',
  'termination-confirmed': '子会话终止确认', reconciled: '只读执行对账',
  'budget-violation': '编辑预算越界', 'budget-remediated': '编辑预算整改',
  'work-baseline': '本轮施工基线',
  'plan-revised': '诏令裁变', 'grade-changed': '改定品级', 'auto-resumed': '自动接续',
  'stop-confirmed': '暂缓终止确认',
  'isolated-workspace-reserved': '独立工作区登记', 'isolated-workspace-ready': '独立工作区就绪',
  'validation-reserved': '核验副本登记', 'validation-started': '隔离核验开始', 'validation-settled': '隔离核验办结',
  'round-planned': '分轮计划', 'criteria-revised': '验收修订', 'budget-expanded': '预算扩容',
  'plan-approved': '前置方案准奏', 'work-item-completed': '子任务办结', 'work-item-next': '依赖派单',
  'knowledge-replayed': '经验回放', 'review-verified': '刑部独立复跑', 'delivery-observed': '交旨已阅',
  'preflight-probe': '开工能力探针', 'probe-reserved': '开工探针登记', 'probe-started': '开工探针开始',
  'probe-settled': '开工探针办结', 'plan-replanned': '方案封驳重拟', 'plan-auto-revised': '中书主动裁变',
  'container-validation-reserved': '容器核验身份登记', 'container-validation-reconciled': '容器终止对账',
  'external-delivery-requested': '授权交付登记', 'external-delivery-recorded': '授权交付留证',
  'review-validation-reserved': '刑部复跑登记', 'review-validation-started': '刑部复跑开始',
  'review-validation-settled': '刑部复跑办结',
  'compensation-start': '失败补偿登记', 'compensation-intent': '逐路径恢复登记',
  'compensation-restored': '路径恢复已核验', 'compensation-blocked': '补偿受阻',
  'compensation-unknown': '补偿结果待核', 'compensation-finished': '补偿核对办结',
  'compensation-error': '补偿合同待核', 'compensation-archived': '补偿记录留档',
  'compensation-unblocked': '补偿阻塞已解除',
  'research-verified': '翰林查证留档', 'audit-verified': '御史稽核留档', 'governance-audited': '御史稽核留档',
  'contract-correction': '节点结果自动补正', 'execution-auto-retry': '确认终止后自动接续',
  'work-self-check-requested': '施工自主自测', 'work-self-check-result': '施工自测结果留档',
  'work-correction-settled': '施工回奏补正结算', 'work-contract-corrected': '施工回奏补正完成',
  'review-check-requested': '刑部独立检查计量', 'probe-check-requested': '开工能力探针计量',
  'delivery-notified': '交旨通知送达', 'delivery-notification-pending': '交旨通知待重试',
}
export function projectTask(t: Task, events: Event[], limits = { maxCalls: 16, maxSteps: 80 }, tokenUsage?: import('./token-budget.ts').TokenSnapshot): any {
  const currentReview = (r: Task['reviews'][number]) => t.reviewFloor === undefined
    || t.attempts.findIndex(a => a.id === r.attemptId) >= t.reviewFloor
  const audit = events.map(e => ({
    id: e.id, timestamp: e.at, at: e.at, task: t.id, actor: '系统',
    action: eventNames[e.kind] ?? e.kind, detail: e.detail, revision: e.revision,
  }))
  const roundNumbers = [...new Set([1, t.round, ...t.attempts.map(a => a.round)])].sort((a, b) => a - b)
  const currentArtifact = t.artifacts.at(-1)
  const stopKind = t.stop ? ({ unknown: 'restart', interruption: 'restart', budget: 'budget',
    quality: t.circuit?.tripped || t.rejections - (t.rejectionBase ?? 0) >= 3 ? 'breaker' : 'quality',
    planning: 'planning', capability: 'capability', authorization: 'authorization', conflict: 'conflict', storage: 'storage' }[t.stop.category])
    : /重启|终止待确认|未结执行/.test(t.stopReason ?? '') ? 'restart'
    : /预算/.test(t.stopReason ?? '') ? 'budget'
    : /三次|断路/.test(t.stopReason ?? '') ? 'breaker' : 'capability'
  const stop = t.stopReason || ['stopped', 'cancelled'].includes(t.status) && t.stop ? {
    ...t.stop, kind: stopKind, reason: t.stop?.reason ?? t.stopReason,
    condition: t.stop?.conditions.join('；') ?? (stopKind === 'restart' ? '先核对精确执行及保存结果，再续办'
      : stopKind === 'breaker' ? '用裁变入口记录新方案或分工，再重置本段断路器'
      : stopKind === 'budget' ? '用预算入口明确扩容本任务额度'
      : '补齐所列能力、权限或证据后续办'), node: '',
  } : null
  const makeAttempt = (a: Attempt, nodeId: string): any => {
    const context = a.snapshot?.context ?? a.context
    const review = t.reviews.filter(r => r.attemptId === a.id).at(-1)
    const artifact = t.artifacts.find(f => f.attemptId === a.id)
      ?? (review ? t.artifacts.find(f => f.id === review.version)
        : t.artifacts.filter(f => {
          const owner = t.attempts.find(x => x.id === f.attemptId)
          return owner?.round === a.round && owner.startAt <= a.startAt
        }).at(-1))
    const version = artifact?.id ?? '尚未留档'
    const state = a.error ? 'blocked' : review?.verdict === 'reject' ? 'rejected' : a.endAt ? 'done' : 'running'
    const files = artifact && artifact.attemptId === a.id ? [
      ...artifact.files.map((f, i) => ({ id: `${artifact.id}/F${i}`, name: f.path, type: 'file', content: f.content ?? '文件已删除', summary: f.content === null ? '已删除' : '正文快照', version })),
      ...(artifact.diff ? [{ id: `${artifact.id}/diff`, name: '改动 diff', type: 'diff', content: artifact.diff, summary: '实际改动', version }] : []),
      ...(artifact.answer ? [{ id: `${artifact.id}/answer`, name: '直答正文', type: 'answer', content: artifact.answer, summary: '模型回奏', version }] : []),
    ] : []
    const owner = artifact && t.attempts.find(x => x.id === artifact.attemptId)
    const targets = owner && artifact ? artifact.files.map((_f, i) => ({
      round: owner.round, node: `R${owner.round}-${owner.role}`, attempt: owner.id, version, id: `${artifact.id}/F${i}`,
    })) : []
    const checks = t.checks.filter(c => c.version === version)
    const verification = checks.length || review ? {
      id: `${a.id}/verification`, actor: review ? roleNames[review.role] : '系统实际核验',
      command: checks.map(c => `${c.command} ${c.args.join(' ')}`).join('\n') || '独立逐项核验',
      output: [...checks.map(c => `${c.id} · ${c.at}\n${c.command} ${c.args.join(' ')}\n${c.isolation ? `隔离核验：${c.isolation.cwd}\n输入 SHA256：${c.isolation.inputHash}\n` : ''}退出码 ${c.exitCode}\n${c.output}`),
        ...(review ? [review.body, ...review.reasons] : [])].join('\n\n'),
      result: review?.verdict === 'reject' || checks.some(c => c.exitCode !== 0) ? 'fail' : 'pass',
      version, targets,
    } : null
    const docs = [
      { type: '诏令', from: '调度方', at: a.startAt, text: a.input, version },
      ...(a.output ? [{ type: '回奏', from: roleNames[a.role], at: a.endAt ?? a.startAt, text: a.output, version }] : []),
      ...(review?.verdict === 'reject' ? [{ type: '封驳', from: roleNames[a.role], at: a.endAt, text: [review.body, ...review.reasons].join('\n'), version }] : []),
      ...(a.error ? [{ type: '停办', from: '系统', at: a.endAt, text: a.error, version }] : []),
    ]
    return {
      id: a.id, round: a.round, kind: kinds[a.role], role: roleNames[a.role], state, version, source: 'harness',
      start: a.startAt, end: a.endAt ?? '—', startedAt: a.startAt, finishedAt: a.endAt,
      childId: a.childId, messageId: a.messageId, reason: a.error ?? '', output: a.output ?? '',
      // 后端存储的是完整原文提示词；不拿今天的清单反填旧输入快照。
      input: { source: 'dispatch', at: a.startAt, requirement: a.snapshot?.original ?? t.text, goal: a.input,
        grade: a.snapshot?.grade ?? '未留存', budget: a.snapshot?.budget, required: a.snapshot?.required ?? [],
        plan: a.snapshot?.plan, roundPlan: a.snapshot?.roundPlan, criteriaVersion: a.snapshot?.criteriaVersion,
        usage: a.snapshot?.usage, proposals: a.snapshot?.proposals, negative: a.snapshot?.negative,
        cwd: a.cwd ?? t.cwd ?? '无', range: context?.scope.join(' · ') || '以派发诏令原文为准',
        acceptance: a.snapshot?.acceptance?.map(c => ({ ...c, state: c.status })) ?? context?.criteria.map(c => {
          const versions = context!.dependencies.flatMap(d => d.artifacts.map(f => f.id))
          const revisions = (t.criteriaRevisions ?? []).filter(r => r.at <= a.startAt)
          const criteriaVersion = revisions.at(-1)?.version ?? 1
          const criteria = revisions.at(-1)?.next ?? t.criteriaRevisions?.[0]?.previous ?? t.plan?.criteria
          const reviews = [...t.reviews.filter(r => {
            const owner = t.attempts.find(x => x.id === r.attemptId)
            return versions.includes(r.version) && owner?.endAt && owner.endAt <= a.startAt
              && (r.criteriaVersion ?? 1) === criteriaVersion
              && criteria?.some(current => current.id === c.id && current.text === c.text)
          }), ...context!.rejections]
          const item = reviews.filter(r => r.items.some(i => i.id === c.id)).at(-1)?.items.find(i => i.id === c.id)
          return { ...c, state: item ? item.passed && item.evidence.length ? 'pass' : 'fail' : 'todo' }
        }) ?? [], orders: [docs[0]],
        dependencies: context?.dependencies.map(d => ({
          id: d.id, kind: kinds[d.role], round: d.round, version: d.artifacts.at(-1)?.id ?? '无文件成果',
          result: d.output, artifacts: d.artifacts.flatMap(f => f.files.map(file => ({
            name: file.path, content: file.content ?? '文件已删除',
          }))),
        })) ?? [],
        rejections: context?.rejections.map(r => ({ type: '封驳', from: roleNames[r.role], text: [r.body, ...r.reasons].join('\n') })) ?? [],
        stop: context?.stopReason ? { reason: context.stopReason, condition: '以派发诏令原文为准' } : null },
      docs, artifacts: files, verification,
      events: audit.filter(e => e.timestamp >= a.startAt && (!a.endAt || e.timestamp <= a.endAt))
        .map(e => ({ ...e, round: a.round, node: nodeId, attempt: a.id, version })),
    }
  }
  const rounds = roundNumbers.map(n => {
    const attempts = t.attempts.filter(a => a.round === n)
    const snapshot = attempts.filter(a => a.snapshot).at(-1)?.snapshot
    const required: Role[] = t.plan?.kind === 'answer' ? ['answer', ...(snapshot ? ['review' as Role] : [])]
      : t.plan ? ['work', ...(snapshot?.required ?? (n === t.round ? [...flowPolicy(t).reviews] : ['review'])) as Role[]] : []
    const roles = [...new Set<Role>([...(n === 1 ? ['plan' as Role] : []), ...required, ...attempts.map(a => a.role)])]
    const nodes = roles.map(role => {
      const id = `R${n}-${role}`
      const runs = attempts.filter(a => a.role === role).map(a => makeAttempt(a, id))
      const latest = runs.at(-1)
      return { kind: kinds[role], role: roleNames[role], state: 'pending', version: '尚未留档',
        start: '—', end: '—', docs: [], artifacts: [], events: [], input: null, output: null, verification: null,
        ...latest, id, attempts: runs, latestAttempt: latest?.id }
    })
    return { n, goal: t.text, nodes }
  })
  const latest = rounds.at(-1)!
  if (stop) stop.node = latest.nodes.find(n => ['running', 'blocked', 'rejected'].includes(n.state))?.id
    ?? latest.nodes.find(n => n.state === 'pending')?.id ?? latest.nodes.at(-1)?.id ?? ''
  const acceptance = (t.plan?.criteria ?? []).map(c => {
    const evidenceHistory = t.reviews.flatMap(r => {
      const a = t.attempts.find(a => a.id === r.attemptId)
      const item = r.items.find(i => i.id === c.id)
      const node = a && rounds.find(round => round.n === a.round)?.nodes.find(node => node.role === roleNames[a.role])
      const run = node?.attempts.find((run: any) => run.id === a?.id)
      return a && item && run ? [{
        round: a.round, node: node!.id, attempt: a.id, version: r.version,
        artifacts: run.verification?.targets ?? [], verification: run.verification?.id,
        actor: roleNames[r.role], at: a.endAt, state: item.passed ? 'pass' : 'fail', output: true,
        source: 'harness', criterion: c, criteriaVersion: r.criteriaVersion ?? 1,
      }] : []
    })
    const required = flowPolicy(t).reviews
    const latestReviews = required.map(role => t.reviews.filter(r => currentReview(r) && r.role === role && r.version === currentArtifact?.id && (r.criteriaVersion ?? 1) === (t.criteriaVersion ?? 1)).at(-1))
    const current = evidenceHistory.filter(e => e.version === currentArtifact?.id && e.round === t.round
      && e.criteriaVersion === (t.criteriaVersion ?? 1)
      && latestReviews.some(r => r?.attemptId === e.attempt && roleNames[r.role] === e.actor
        && r.items.some(i => i.id === c.id && i.passed === (e.state === 'pass'))))
    const passed = latestReviews.every(r => r?.verdict === 'pass' && r.items.some(i => i.id === c.id && i.passed && i.evidence.length))
    const failed = latestReviews.some(r => r?.items.some(i => i.id === c.id && !i.passed))
    const evidenceRef = failed ? current.filter(e => e.state === 'fail').at(-1) : current.at(-1)
    return { ...c, state: failed ? 'fail' : passed && evidenceRef ? 'pass' : 'todo',
      evidence: evidenceRef?.node ?? '', evidenceRef, evidenceHistory }
  })
  if (t.plan?.kind === 'answer' && t.delivery?.version === currentArtifact?.id && currentArtifact?.answer
    && (t.criteriaVersion ?? 1) === (t.delivery?.manifest?.criteriaVersion ?? 1)) {
    for (const a of acceptance) a.state = 'pass'
  }
  const revisionPlanHash = t.plan ? planFingerprint(t.plan) : undefined
  return {
    id: t.id, title: t.text.slice(0, 56), requirement: t.text, status: t.status === 'cancelled' ? 'canceled' : t.status,
    tier: t.plan?.kind === 'answer' ? '直答' : t.grade ?? '待判级', role: t.preferredRole ?? '中书令',
    origin: t.source.startsWith('mention:') ? '@npc / 角色' : t.source.startsWith('board:') ? '看板下旨' : '/npc', cwd: t.workspace?.cwd ?? t.cwd ?? '无需工作目录',
    sourceCwd: t.cwd ?? '', workspace: t.workspace,
    range: t.plan?.scope.join(' · ') || '尚未拟定', branch: '交付本地文件',
    createdAt: t.createdAt, updatedAt: events.at(-1)?.at ?? t.createdAt,
    at: t.createdAt, updated: events.at(-1)?.at ?? t.createdAt,
    deliveryVersion: t.delivery?.version ?? '',
    criteriaVersion: t.criteriaVersion ?? 1, criteriaRevisions: t.criteriaRevisions ?? [], roundPlans: t.roundPlans ?? [],
    manifest: t.delivery?.manifest, replay: t.replay, workItems: t.plan?.workItems ?? [], workItemsDone: t.workItemsDone ?? [],
    archived: t.archived, rejected: t.rejections, delivery: t.delivery?.report ?? null,
    externalDelivery: t.externalDelivery,
    revisionNegatives: t.plan ? t.negative.filter(n => 'planHash' in n && 'criteriaVersion' in n
      && n.planHash === revisionPlanHash && n.criteriaVersion === (t.criteriaVersion ?? 1)) : [],
    notification: t.notification,
    rejectionDecisionAvailable: t.status === 'stopped' && stopKind === 'breaker' && !!t.plan
      && !t.activeAttempt && !t.activeValidation && !t.activeDelivery && t.rootState !== 'unknown'
      && !t.compensationBlock && (!t.compensation || t.compensation.state === 'completed'),
    resumeBlocked: t.compensationBlock || t.compensation && t.compensation.state !== 'completed'
      ? '失败补偿未结，请先按原合同对账，不能续办或裁变'
      : t.activeAttempt || t.activeValidation || t.activeDelivery || t.rootState === 'unknown'
        ? '精确执行仍在途，请先对账，不能直接续办'
        : t.circuit?.tripped || t.rejections - (t.rejectionBase ?? 0) >= 3
          ? '本段已断路，请有据裁变，不能直接续办' : '',
    stop, acceptance, rounds, tokenUsage, budget: { calls: t.calls - (t.commandCalls ?? 0),
      totalCalls: t.calls, commandCalls: t.commandCalls ?? 0, steps: t.steps, ...limits, ...t.limits,
      tokens: tokenUsage ? tokenUsage.unknown || tokenUsage.pending ? `${tokenUsage.used}（另有待核/预留）` : tokenUsage.used : '未提供',
      maxTokens: tokenUsage?.limit ?? '未配置硬限' },
    audit, auditEventNames: eventNames, raw: { format: 'onenpc.v3', task: t, events },
  }
}
