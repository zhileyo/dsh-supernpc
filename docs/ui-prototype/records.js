/* 模拟档案契约：节点保留当前投影，attempts 保存逐次办差原文；不接入真实宿主。 */
(() => {
  const copy = value => JSON.parse(JSON.stringify(value))
  const now = () => new Date().toISOString()
  function snapshot(node) {
    return copy({
      version: node.version, kind: node.kind, role: node.role, state: node.state,
      start: node.start, end: node.end, input: node.input || null, output: node.output || null,
      docs: node.docs || [], artifacts: node.state === 'done' ? node.artifacts || [] : [],
      verification: node.verification || null, events: node.events || []
    })
  }
  function identify(round, node, attempt) {
    return { round: round.n, node: node.id, attempt: attempt.id, version: attempt.version }
  }
  function stamp(round, node, attempt) {
    node.artifacts = (node.artifacts || []).map((a, i) => ({ ...a, id: `${attempt.id}/F${i + 1}`, version: node.version }))
    if (node.verification) node.verification = { ...node.verification, id: `${attempt.id}/V1`, ...identify(round, node, attempt) }
  }
  function begin(t, round, node) {
    node.attempts ||= []
    const attempt = {
      id: `${t.id}/R${round.n}/${node.id}/E${node.attempts.length + 1}`,
      round: round.n, source: 'simulation', startedAt: now(), finishedAt: null,
      ...snapshot(node), events: []
    }
    node.attempts.push(attempt)
    node.latestAttempt = attempt.id
    stamp(round, node, attempt)
    Object.assign(attempt, snapshot(node))
    return attempt
  }
  function finish(node, reason = '') {
    const attempt = node.attempts?.find(a => a.id === node.latestAttempt)
    if (!attempt || attempt.finishedAt) return
    Object.assign(attempt, snapshot(node), { finishedAt: now(), reason })
  }
  function artifactRefs(round, node) {
    const attempt = node.attempts?.find(a => a.id === node.latestAttempt)
    return attempt && attempt.state === 'done'
      ? attempt.artifacts.map(a => ({ ...identify(round, node, attempt), id: a.id }))
      : []
  }
  function targets(round, node) {
    const dependencies = round.nodes.slice(0, round.nodes.indexOf(node)).filter(n => n.state === 'done')
    const build = dependencies.find(n => n.kind === '施工')
    return build ? artifactRefs(round, build) : []
  }
  function bind(t, round, node) {
    const attempt = node.attempts?.find(a => a.id === node.latestAttempt)
    if (!attempt?.finishedAt || !['done', 'rejected'].includes(attempt.state)) return
    for (const a of t.acceptance.filter(a => a.evidence === node.id)) {
      const quality = ['初审', '复审', '验收', '前置评审'].includes(node.kind)
      const refs = quality ? attempt.verification?.targets || [] : artifactRefs(round, node)
      const state = attempt.state === 'rejected' || attempt.verification?.result === 'fail' ? 'fail' : 'pass'
      const ref = {
        ...identify(round, node, attempt), artifacts: refs,
        verification: attempt.verification?.id || null,
        actor: attempt.verification?.actor, at: attempt.finishedAt, state,
        output: !!attempt.output, source: attempt.source, criterion: { id: a.id, text: a.text }
      }
      // 文件任务的通过必须有可访问正文；质量门还必须有当前成果的独立验证。
      if (state === 'pass' && (!attempt.output || (t.tier !== '直答' && !refs.length) || (quality && attempt.verification?.result !== 'pass'))) continue
      a.evidenceHistory ||= []
      a.evidenceHistory.push(copy(ref))
      a.evidenceRef = ref
      a.state = state
      delete a.evidenceNotice
    }
  }
  function resolveEvidence(t, a) {
    const ref = a.evidenceRef
    if (!ref || !['pass', 'fail'].includes(a.state) || ref.state !== a.state || ref.round !== t.rounds.at(-1).n) return null
    const round = t.rounds.find(r => r.n === ref.round)
    const node = round.nodes.find(n => n.id === ref.node)
    const attempt = node?.attempts?.find(x => x.id === ref.attempt)
    if (!attempt || attempt.incomplete || !attempt.finishedAt || node.latestAttempt !== ref.attempt || node.version !== ref.version || attempt.version !== ref.version) return null
    if (ref.output && !attempt.output) return null
    if (ref.criterion && (ref.criterion.id !== a.id || ref.criterion.text !== a.text)) return null
    if (ref.verification && (attempt.verification?.id !== ref.verification || attempt.verification.result !== a.state || attempt.verification.version !== ref.version)) return null
    if (ref.verification && (ref.artifacts || []).some(file => !(attempt.verification.targets || []).some(target => ['round', 'node', 'attempt', 'version', 'id'].every(key => target[key] === file[key])))) return null
    for (const file of ref.artifacts || []) {
      const owner = round.nodes.find(n => n.id === file.node)
      const run = owner?.attempts?.find(x => x.id === file.attempt)
      if (!run || file.round !== round.n || owner.latestAttempt !== file.attempt || owner.version !== file.version || run.version !== file.version || !run.artifacts.some(x => x.id === file.id && x.content?.trim())) return null
      if (ref.verification && owner.id !== node.id && attempt.verification.actor === owner.role) return null
    }
    return { round, node, attempt, ref }
  }
  function invalidate(t) {
    for (const a of t.acceptance) {
      if (['pass', 'fail'].includes(a.state) && !resolveEvidence(t, a)) {
        a.state = 'todo'
        a.evidenceNotice = a.evidenceRef ? '旧核验不适用于当前轮次或成果版本，待重新核验。' : '旧记录缺少轮次、办差与成果版本关联，待补核验。'
      }
    }
  }
  function seed(t) {
    for (const round of t.rounds) for (const node of round.nodes) {
      if (!node.input) continue
      const attempt = begin(t, round, node)
      attempt.source = 'seed'
      attempt.startedAt = null
      if (node.verification) {
        node.verification.targets = ['初审', '复审', '验收', '前置评审'].includes(node.kind) ? targets(round, node) : artifactRefs(round, node)
        stamp(round, node, attempt)
      }
      if (node.state !== 'running') {
        finish(node, '预置模拟记录')
        attempt.finishedAt = `示例：${node.end === '—' ? node.start : node.end}`
      }
    }
    for (const node of t.rounds.at(-1).nodes) bind(t, t.rounds.at(-1), node)
    invalidate(t)
  }
  function migrate(t) {
    for (const round of t.rounds) for (const node of round.nodes) {
      if (node.attempts?.length || !node.input) continue
      // 仅保存现存字段；不猜测旧执行次数、时间、验证或缺失公文。
      const attempt = {
        id: `${t.id}/R${round.n}/${node.id}/legacy`, round: round.n,
        source: 'legacy', incomplete: true, startedAt: null, finishedAt: null,
        ...snapshot(node)
      }
      node.attempts = [attempt]
      node.latestAttempt = attempt.id
    }
    invalidate(t)
  }
  function correctSeedIdentities(t) {
    const revised = new Map()
    for (const round of t.rounds) for (const node of round.nodes) {
      const latest = node.attempts?.find(a => a.id === node.latestAttempt)
      const snapshots = [...(latest?.source === 'seed' ? [node] : []), ...(node.attempts || []).filter(a => a.source === 'seed')]
      for (const snapshot of snapshots) {
        if (snapshot.kind === '立项') for (const event of snapshot.events || []) {
          const detail = `${NPCStatus.get('node', 'pending').label} → ${NPCStatus.get('node', 'running').label} · ${snapshot.version}；仅为模拟流转记录`
          if (event.action === '派发（示例）' && event.actor === '尚书令' && event.detail === detail &&
            event.version === snapshot.version && event.at === snapshot.start) event.actor = '中书令'
        }
        const verification = snapshot.verification
        // 仅纠正已识别的旧预置模板，不重写模拟执行或用户核验。
        if (verification?.actor !== '刑部尚书' || verification.command !== 'node --test tests/export.test.js' ||
          verification.output !== '# tests 8\n# pass 8\n# fail 0\n范围比对：2 个任务文件，无越范围改动') continue
        const quality = ['初审', '复审', '验收', '前置评审'].includes(snapshot.kind)
        if (verification.id) revised.set(verification.id, quality ? snapshot.role : undefined)
        if (quality) verification.actor = snapshot.role
        else snapshot.verification = null
      }
    }
    for (const a of t.acceptance) for (const ref of [...(a.evidenceHistory || []), ...(a.evidenceRef ? [a.evidenceRef] : [])]) {
      if (ref.source === 'seed' && revised.has(ref.verification)) ref.actor = revised.get(ref.verification)
    }
    invalidate(t)
  }
  window.NPCRecords = { begin, finish, targets, bind, resolveEvidence, invalidate, seed, migrate, correctSeedIdentities }
})()
