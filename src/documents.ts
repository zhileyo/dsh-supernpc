import type { Artifact, Check, Negative, Plan, Review, Role, Task } from './domain.ts'
import { roleNames } from './domain.ts'
import { defaultResearchOrigins } from './research.ts'
import { requirementMenu } from './model-contract.ts'
import { planFingerprint } from './governance.ts'

export interface AllowedCommand { command: string; args: string[] }

/** 公文口径沿用参考制度的诏令、回奏、封驳三段式，避免插件自造另一套行文。 */
const line = (label: string, value: string) => `- ${label}：${value}`
const render = (spec: { command: string; args: string[] }) => `${spec.command} ${spec.args.join(' ')}`.trim()
const list = (items: string[], bullet = '  ') => items.map(item => `${bullet}${item}`).join('\n')
const shortId = (task: Task) => task.id.slice(0, 8)
/** 当前流水线只采集离线隔离命令；模型描述不能升级为浏览器运行证据。 */
export function deliveryLimitations(task: Task, artifact: Artifact, reviews: Review[]): string[] {
  return [...new Set([
    ...reviews.filter(r => r.version === artifact.id && (r.criteriaVersion ?? 1) === (task.criteriaVersion ?? 1))
      .flatMap(r => r.limitations ?? []),
    ...(artifact.files.some(f => /\.html?$/i.test(f.path))
      ? ['真实浏览器交互、布局及在线请求未由本流水线验证；Node 模拟 DOM/网络和离线检查仅证明对应脚本逻辑'] : []),
  ])]
}
export function deliveryFindings(task: Task) {
  const findings = new Map<string, { id: string; kind: 'risk' | 'follow-up'; text: string; state: 'open' | 'resolved' }>()
  for (const attempt of task.attempts.filter(a => a.role === 'work' && task.artifacts.some(f => f.attemptId === a.id))) {
    const value = (attempt.structured as { findings?: unknown })?.findings
    if (value === undefined) {
      const legacy = attempt.output?.match(/遗留[：:]\s*([^\n]+)/)?.[1]?.trim()
      if (legacy && !/^(?:无|暂无|无。)$/.test(legacy)) findings.set(`legacy:${attempt.id}`, {
        id: `legacy:${attempt.id}`, kind: 'follow-up', text: legacy, state: 'open',
      })
      continue
    }
    if (!Array.isArray(value)) throw new Error('施工遗留合同必须为数组')
    for (const item of value) {
      if (!item || typeof item.id !== 'string' || !item.id.trim() || !['risk', 'follow-up'].includes(item.kind)
        || typeof item.text !== 'string' || !item.text.trim() || !['open', 'resolved'].includes(item.state)) throw new Error('施工遗留条目缺少标识、状态或正文')
      findings.set(item.id, item)
    }
  }
  return [...findings.values()].filter(f => f.state === 'open')
}

/** 立项诏令：中书令只产出计划元数据，不施工。 */
export function planOrder(input: { task: Task; allowed: AllowedCommand[]; researchOrigins?: readonly string[]; modelDraft?: boolean }): string {
  const { task, allowed } = input
  const sample = allowed.length ? `[{"id":"c1","command":${JSON.stringify(allowed[0].command)},"args":${JSON.stringify(allowed[0].args)}}]` : '[{"id":"c1","command":"node","args":["--check","app.js"]}]'
  return [
    '【诏令 · 立项】你是中书令：把一句话需求转成可逐条核对的验收清单与改动范围，只返回结构化计划，不动手改文件。',
    ...(input.modelDraft ? [
      '以下 JSON 字符串是完整用户原旨；其余文字为宿主说明，不纳入用户需求。',
      `用户原旨：${JSON.stringify(task.text)}`,
      `宿主需求编号表：${JSON.stringify(requirementMenu(task.text))}`,
    ] : [line('目标', task.text)]),
    line('工作目录', task.cwd ?? '无'),
    line('偏好角色', task.preferredRole ?? '无'),
    line('下旨品级', task.requestedGrade ? `${task.requestedGrade}（修改类最低门槛；实际风险更高时自动提高，直答另走独立核验）` : '自动判级'),
    line('可选验证环境', allowed.length ? '以下命令已有宿主环境配置，可按需选用；其他检查由你按验收拟定' : '无预设；按任务和现有程序拟定验证命令，无需用户预先配置'),
    ...(allowed.length ? [list(allowed.map(render))] : []),
    '',
    '各字段的要求：',
    '- kind：answer 表示只回答问题、不碰文件；change 表示要改文件。',
    '- 先用 npc_list 查看目录，按需 npc_read 读取项目规则、源码及 package.json，npc_search 查找相关实现；读范围是项目，写范围仍是 scope。先调查再确定路径与验证，不猜项目结构。',
    '- factors：files 改动文件数、domains 涉及领域数（代码/文档/环境/部署各算一个）、risk 取 none|environment|production|irreversible、parallel 是否需要并行。',
    '- scope：改动范围，只能写**相对工作目录的路径**，一项一个文件或目录（如 "weather.html"、"src/ui/"）。不得写说明文字、不得写绝对路径、不得写 ".." 或 ".git"。',
    ...(input.modelDraft ? [
      '- criteria：每条只写 text（怎么算过）、requirements（对应的宿主需求编号数组）、checks（command/args 数组）和 observations（独立观察正文数组）。按原旨给最少且完整的标准，必须覆盖所有需求编号；自行判断对应关系，不把无关检查映射所有需求。',
      '- 原旨、字符位置、验收版本、需求/验收/检查/观察/子任务标识由宿主生成，不填写 acceptance、id 或标识引用。',
    ] : [
    '- criteria：按原旨给最少且完整的逐条验收标准，每条给 id 与 text；text 写清「怎么算过」，小任务不为凑数量拆条。',
    '- acceptance：original 可省略，完整原旨由系统固定绑定；criteriaVersion 首版1；requirements 每项给 id、text，text 使用原旨中的完整片段并覆盖全部原旨，包括分工、预算、自测、独立验收、流程和交旨要求，保留标点及列表前缀，不重叠、不遗漏。字符位置由系统计算，无需自行计算 start/end。',
    '- 每条 criteria 必须给 requirementIds、checkIds、observationIds，分别引用需求、对应验证、独立观察。不得用一个无关成功命令替代全部验收。observations 每项 id、text；直答至少有相应独立正文观察。',
    ]),
    '- checks：按验收标准拟定 command 与 args；change 至少一条，answer 可为空。命令在施工完成后对成果副本实际执行，立项不要求已有产物。使用可用的离线程序；多进程命令需宿主容器能力。检查须能证明对应标准，不能仅打印成功。',
    '- 单进程验证：默认 macOS 隔离禁止派生子进程，包括 Node 内的 child_process、execFileSync、spawn、shell、npm 和默认 node --test。CLI 可导出 run 函数，在同一进程直接调用并捕获输出/退出状态；或直接以 node cli.mjs 分别检查正常与错误输入。测试集合用单进程脚本或 node --test --test-isolation=none。不要用“刑部非沙箱复测”或备注豁免必需检查。',
    `- 多进程环境仅限以下精确配置的命令及参数：${JSON.stringify(allowed.filter(a => 'container' in a).map(a => ({ command: a.command, args: a.args })))}；没有配置时按单进程方案拟定。合并相关样例和断言，避免每个样例另起一次命令。`,
    '- 浏览器与在线请求：当前隔离检查没有联网浏览器能力。Node/VM 模拟 DOM 或 fetch 只能验证脚本逻辑；原旨明确要求真实浏览器/在线可达时，必须保留对应验收要求，缺能力交代受阻，不得用模拟检查降低标准。',
    '- budget：本轮最多改动几个文件（正整数）；超出即封驳回炉。',
    input.modelDraft
      ? '- workItems：L/XL 必填，每项 role、scope、criteria（验收条目序号，从1起）、dependsOn（子任务序号，从1起）、goal；不填写 id。必须覆盖全部验收且依赖无环，按本地范围依次执行。'
      : '- workItems：L/XL 必填的子任务编成，数组内每项含 id、role（工部尚书/户部尚书/兵部尚书/礼部尚书）、scope（总范围内路径）、criteria（验收标识）、dependsOn（子任务标识）、goal。必须覆盖全部验收且依赖无环；按本地范围依次执行。生产、不可逆或跨仓操作仍需要外部能力和明确授权。',
    '- proposal：L/XL 施工前给结构化方案，changes 写做什么，verification 写如何验证，done 写完成定义；普通环境配置修改不需要额外前置批准，但仍独立验收。编辑部署配置不是执行生产部署。',
    '- research：原旨需要外部版本或事实查证时给 question 与 urls（1～5个 HTTPS 地址）。仅宿主授权来源可读；引用必须保留原文、版本和来源哈希。',
    `本次可读 HTTPS 来源：${JSON.stringify(input.researchOrigins ?? defaultResearchOrigins)}；可用 npc_fetch 先核对正文。`,
    '',
    input.modelDraft
      ? '草案示例（按实际任务拟定）：{"kind":"answer","factors":{"files":0,"domains":1,"risk":"none","parallel":false},"scope":[],"criteria":[{"text":"回答完整且有依据","requirements":[1],"checks":[],"observations":["独立核对回答正文与原旨"]}]}'
      : `示例（只示意形状，checks 需按实际验收拟定）：{"kind":"change","factors":{"files":1,"domains":1,"risk":"none","parallel":false},"scope":["weather.html"],"criteria":[{"id":"ac1","text":"weather.html 用浏览器打开即显示可读的天气面板"}],"checks":${sample},"budget":1}`,
    '',
    '禁止：绕过隔离执行、把说明文字写进 scope、删减或改写验收条目、提交/推送/发布。',
  ].join('\n')
}

export function modelRevisionOrder(task: Task, allowed: AllowedCommand[]) {
  return [
    '【中书封驳裁变】依据独立封驳主动纠错或换施工方案、分工；不得重复被否方案。',
    `用户原旨：${JSON.stringify(task.text)}`,
    `固定原方案：${JSON.stringify(task.plan)}`,
    `封驳与负证据：${JSON.stringify(task.negative)}`,
    `可选验证环境：${JSON.stringify(allowed)}`,
    `验收来源：${task.criteriaOwner ?? '历史未知（不可自动改标准）'}`,
    `当前负证据编号：${JSON.stringify(task.negative.filter((n): n is import('./governance.ts').NegativeEvidence => 'bodyHash' in n)
      .filter(n => n.planHash === planFingerprint(task.plan!) && n.criteriaVersion === (task.criteriaVersion ?? 1))
      .map((n, i) => ({ number: i + 1, ...n })))}`,
    '- factors、scope、proposal、budget 按实际方案填写；不填写 kind、acceptance、criteria、observations 或任何 id。',
    '- checks 按原方案检查顺序给 command/args，不删检查。检查须证明未变标准或有据纠错后的新版标准；默认单进程隔离禁止 child_process、npm 与派生进程，不能把模拟 DOM/网络算真实浏览器验收。',
    '- workItems 每项只给 role、scope、goal、criteria（固定验收顺序编号，从1起）和 dependsOn（子任务顺序编号，从1起）。必须覆盖全部验收且依赖无环。',
    '- 中书生成的错误标准可用 criteriaCorrections:[{criterion:验收顺序编号,text:纠正正文,reason:原旨与封驳依据}]，观察错误用 observationCorrections:[{observation:观察顺序编号,text,reason}]。不能删条目、改变原旨或需求映射、降低用户要求；用户给定标准不可自动改。新版本由宿主生成，须独立复审。',
    '- 连续封驳裁变须 resolutions:[{negative:当前负证据编号,resolution:根因解决依据,previous:原方案实现片段,next:新方案实现片段}] 逐项说明。只有方案正文变化时，resolution 须含负证据 rootCause 和精确 previous/next，片段须存在各自方案 changes 中；不得只换措辞或扩预算。',
    '- 原旨、用户要求、条目映射、独立质量门与权限不变；中书生成正文的纠错须按上述合同留据并独立复审。只读调查，不施工、不提交、不发布。',
  ].join('\n')
}

/** 施工诏令：把计划翻译成执行方看得懂的公文，含越界与改标准的明文禁令。 */
export function decree(input: {
  task: Task; plan: Plan; cwd: string; rejected: Review[]; failures: Check[]; negative: Negative[]
  item?: import('./governance.ts').WorkItem
  modelDraft?: boolean
}): string {
  const { task, plan, cwd, rejected, failures, negative, item } = input
  const paths = item?.scope ?? plan.scope
  const scope = paths.length ? list(paths) : '  （未声明范围：本单不得改动任何文件）'
  const criteria = list(plan.criteria.filter(c => !item || item.criteria.includes(c.id)).map(c => `${c.id} ${c.text}`))
  const checkIds = new Set(plan.criteria.filter(c => !item || item.criteria.includes(c.id)).flatMap(c => c.checkIds ?? []))
  const checks = list(plan.checks.filter(c => checkIds.has(c.id)).map(render)) || '  （无本项检查）'
  const history = rejected.length
    ? list(rejected.flatMap(r => [`【${roleNames[r.role]}封驳】${r.body}`, ...r.reasons.map(x => `  要求：${x}`)]))
    : '  （无）'
  const failed = failures.length
    ? list(failures.map(c => `${render(c)} → 退出码 ${c.exitCode}：${c.output.split('\n').slice(0, 6).join(' / ')}`))
    : '  （无）'
  const proven = negative.length ? list(negative.map(n => `第 ${n.round} 轮：${n.reason}`)) : '  （无）'
  return [
    `【诏令 #TASK-${shortId(task)}】第 ${task.round} 轮`,
    line('目标', task.text),
    line('工作目录', cwd),
    ...(item ? [line('当前派单', JSON.stringify(item)),
      line('已完成子项', JSON.stringify(task.workItemsDone ?? [])),
      '本回奏仅描述当前子项。整单后续子项由系统依赖台账调度。'] : []),
    line('改动范围', '范围外一律禁改，越界改动会导致封驳'),
    scope,
    line('本轮可捆绑编辑数 b_t', plan.budget ? String(plan.budget) : '未声明'),
    line('本项前轮剩余工作', JSON.stringify((task.remaining ?? []).filter(p => paths.some(s => p === s || s.endsWith('/') && p.startsWith(s))))),
    line('本轮独立计划', JSON.stringify(task.roundPlans?.at(-1) ?? null)),
    line('验收版本', String(task.criteriaVersion ?? 1)),
    line('开工经验回放', JSON.stringify(task.replay ?? { status: 'not-searched' })),
    line('开工能力探针', JSON.stringify(task.probes ?? [])),
    line('版本研究原文与证据', JSON.stringify(task.research ?? null)),
    line('验收标准', '唯一事实源，不得增删条目、不得降低标准'),
    criteria,
    line('相关验收检查', '整单施工完成后由刑部独立执行；涉及后续文件的检查等文件就绪。自测可按本项拟定有效命令，合并同类断言，不重复逐例调用'),
    checks,
    line('前轮封驳与失败记录', ''),
    history,
    failed,
    line('已证伪做法', '不要重复尝试'),
    proven,
    '',
    '- 禁止事项：改动范围外文件、修改或删减验收标准、提交/推送/发布、把未验证的结论写成已验证。',
    '- 回报格式：先给一段【施工方案】，写清 做什么／如何验证／done 的定义；随后按【回奏】给 状态（完成/受阻）／改动（文件清单，须在范围内，越界单列）／验证（跑了什么、结果如何，贴关键输出）／关联／遗留（无则写"无"）。',
    input.modelDraft
      ? `- 结构化结果：status 仅指本项，完成用 completed，无需 remaining；尚未完成用 progress 和 remaining（本项路径序号，从1起）。本项路径编号：${JSON.stringify(paths.map((path, i) => ({ number: i + 1, path })))}。整单后续由宿主调度。`
      : '- 结构化结果：status 仅指本项，取 progress 或 completed；remaining 仅列本项尚未完成的路径。本项完成用 completed 和空 remaining，不能填后续子项路径；本项需分轮才用 progress。整单是否完成由系统判断。',
    input.modelDraft
      ? '- findings：仅写 kind=risk|follow-up、text、state=open|resolved，宿主绑定标识；同项后轮保留正文并更新状态，未解决不得省略。'
      : '- findings：按 id 保存风险与后续事项，kind=risk|follow-up、text、state=open|resolved；同项后轮更新状态，未解决不得省略。',
    '- 可用工具以实际 schema 为准：npc_list/read/search 可调查项目，npc_write/delete 仅修改声明范围；npc_exec 自主运行隔离自测并根据真实输出修正，自测不代替最终独立验收；npc_fetch 查证宿主允许的资料。缺工具时不反复调用不存在的全局工具。',
    '- 额度：模型调用与命令分开计量，自测命令消耗累计步骤；尽量单次命令合并多样例和断言，保留真实结果，避免重复自证。',
  ].join('\n')
}

/** 从回奏正文里取出【施工方案】块；没有则返回 undefined。 */
export function proposalOf(output: string): string | undefined {
  const marker = '【施工方案】'
  const start = output.indexOf(marker)
  if (start < 0) return undefined
  const rest = output.slice(start + marker.length)
  const next = rest.search(/【[^】]+】/)
  const body = (next < 0 ? rest : rest.slice(0, next)).trim()
  return body || undefined
}

/** 评审诏令：只认成果正文与验证记录，禁止自证。 */
export function reviewOrder(input: {
  task: Task; role: Role; artifact: Artifact; checks: Check[]; reviews: Review[]
  modelDraft?: boolean
}): string {
  const { task, role, artifact, checks, reviews } = input
  const refs = [`artifact:${artifact.id}`, ...checks.map(c => `check:${c.id}`),
    ...(task.plan?.observations ?? []).map(o => `observation:${o.id}`)].join('、')
  return [
    `【独立评审】你是${roleNames[role]}，只审不改，逐条核对，证据不足不得通过。`,
    line('目标', task.text),
    line('完整立项方案', JSON.stringify(task.plan)),
    line('当前品级与必经审方', `${task.grade ?? '未判级'}；${JSON.stringify(task.attempts.find(a => a.id === artifact.attemptId)?.snapshot?.required ?? [])}`),
    line('验收版本', String(task.criteriaVersion ?? 1)),
    line('施工时完整快照', JSON.stringify(task.attempts.find(a => a.id === artifact.attemptId)?.snapshot ?? null)),
    line('本轮计划', JSON.stringify(task.roundPlans?.find(p => p.round === task.round && p.criteriaVersion === (task.criteriaVersion ?? 1)) ?? null)),
    line('版本研究原文与证据', JSON.stringify(task.research ?? null)),
    line('验收标准', '逐条判定，缺证据即不通过'),
    '同时核对原旨：intent 必须按原始任务判定；清单及成果遗漏任何原旨要求时 coversOriginal=false 且 reject，不以局部通过冒充整单通过。',
    list(task.plan!.criteria.map(c => `${c.id} ${c.text}`)),
    line('改动范围', JSON.stringify(task.plan!.scope)),
    line('成果版本', artifact.id),
    line('完整成果', JSON.stringify(artifact)),
    line('待核风险与后续', JSON.stringify(deliveryFindings(task))),
    line('独立观察条目', JSON.stringify(task.plan!.observations ?? [])),
    input.modelDraft
      ? '按上述验收顺序返回 items，每项仅 passed 和 reason（实际核对依据或具体缺陷）；按观察顺序返回 observations，每项仅 passed 和 output（实际观察正文）。原旨、版本、标识及证据引用由宿主绑定。'
      : '每项验收的证据须逐项按 checkIds / observationIds 引用。观察回报 observations 数组，每项 id、passed、output；output 保存实际核对结果。',
    line('实际验证', JSON.stringify(checks)),
    '上述为本版刑部已实际独立执行的检查。直接引用 check:id，不要求再次调用 npc_verify；该工具默认仅查询已有记录。确需重跑必须说明 rerunReason。格式补正不得重新执行。',
    'limitations 数组明确列出未验场景及能力边界，无则空数组。Node 模拟 DOM/fetch 不能证明真实浏览器交互、布局或在线请求。原旨必需的场景缺证据须 reject，不能用 limitations 代替必需验收。',
    line('本单已保存评审', JSON.stringify(reviews)),
    line('本版施工回奏', task.attempts.find(a => a.id === artifact.attemptId)?.output ?? '缺失'),
    line('本版施工方案', JSON.stringify(task.proposals.filter(p => p.attemptId === artifact.attemptId))),
    line('前轮已证伪做法', JSON.stringify(task.negative)),
    line('派单依赖原文', JSON.stringify(task.attempts.find(a => a.id === artifact.attemptId)?.context?.dependencies ?? [])),
    ...(input.modelDraft ? [
      '无需 version/id/evidence/verdict/body/reasons；宿主按本版实际证据绑定引用并汇总逐项判断。reason 须指出核对依据；不通过须指出缺陷与修改要求，不得只写“不通过”。',
    ] : [
      `只允许引用 ${refs}；引用其它标识一律视为无效证据。`,
      `引用与论证分离：version=${JSON.stringify(artifact.id)}，不添加引用前缀；items[].evidence 每个元素仅为一个完整引用，不附加解释。逐项论证按验收 id 完整写入 body，封驳理由写入 reasons。`,
      '结论口径：pass 表示逐条通过；reject 必须在 reasons 里按【封驳】格式写「逐条硬伤（缺陷/安全/偏离需求/越界改动）+ 要求修改的点」，不得只写"不通过"。',
    ]),
  ].join('\n')
}

/** 封驳公文：让被驳方拿到可行动的修改要求。 */
export function rebuttal(input: { task: Task; review: Pick<Review, 'role' | 'body' | 'reasons'> }): string {
  const { task, review } = input
  return [
    `【封驳 #TASK-${shortId(task)}】`,
    line('结论', '驳回'),
    line('来源', roleNames[review.role]),
    line('理由', ''),
    list(review.reasons.length ? review.reasons : [review.body]),
    line('要求', '按上述逐条修改后重新提交评审'),
    line('期限', '下一轮'),
  ].join('\n')
}

/** 交旨回奏：字段与参考制度的回奏一致，另附机器证据。 */
export function dispatchReport(input: {
  task: Task; artifact: Artifact; checks: Check[]; reviews: Review[]; cwd: string
}): string {
  const { task, artifact, checks, reviews, cwd } = input
  const files = artifact.files.length ? artifact.files.map(f => `  ${f.path}`).join('\n') : '  （直答，无文件）'
  const limitations = deliveryLimitations(task, artifact, reviews)
  return [
    `【交旨回奏 #TASK-${shortId(task)}】`,
    line('状态', '✅ 完成'),
    line('未验项与验证边界', limitations.length ? limitations.join('；') : '未声明额外未验项；通过范围仅限下列实际检查与独立观察'),
    line('目标', task.text),
    line('改动', '均在诏令范围内'),
    files,
    line('验证', ''),
    list(checks.map(c => `${c.id}（${c.command.split(/[\\/]/).at(-1)}）→ 退出码 ${c.exitCode}${c.interrupted ? `；${c.interrupted}` : ''}`)),
    line('证据详情', '完整命令、参数、脚本与输出保留在本任务刑部节点的验证详情，按检查标识查阅'),
    line('关联', `${cwd}；成果版本 ${artifact.id}；SHA256 ${artifact.hash}`),
    ...(task.workspace ? [line('来源项目', `${task.workspace.source}；${task.workspace.mode === 'files'
      ? `文件模式；文本基线 ${task.workspace.baseline?.hash ?? '未知'}；Git 提交不适用`
      : `Git 基线 ${task.workspace.base ?? '空仓'}`}；成果保留在独立工作区，未回写来源目录`)] : []),
    line('逐项验收', ''),
    list(task.plan!.criteria.map(c => `${c.id} ${c.text}：${reviews.every(r => r.items.some(i => i.id === c.id && i.passed)) ? '通过' : '缺证据'}（${[...new Set(reviews.flatMap(r => r.items.filter(i => i.id === c.id).flatMap(i => i.evidence)))].join('；')}）`)),
    line('独立评审', reviews.map(r => roleNames[r.role]).join('、')),
    line('遗留', deliveryFindings(task).map(f => f.text).join('；') || '无已声明的待办事项，参见独立评审及工作区交付边界'),
    line('提交/发布', ''),
    ...(task.externalDelivery?.actions.length ? [list(task.externalDelivery.actions.map(a =>
      `${a.kind} ${a.target}：${a.state}；${a.outcome?.externalId ?? '无外部版本'}；${a.outcome?.evidence ?? a.reason ?? '无执行结果'}`))]
      : ['未执行；交付本地文件；报告由规则层按实际证据整理']),
  ].join('\n')
}
