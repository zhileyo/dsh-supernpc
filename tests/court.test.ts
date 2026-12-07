import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as court from '../src/court.ts'
import {
  appendStatement, buildPrompt, buildSummaryPrompt, concludeCourt, courtMarkdown, courtView,
  courtSummary, createCourtSession, emptyCourt, fallbackSummary, nextSpeaker, sayByEmperor, simulateStatement,
} from '../src/court.ts'

test('开殿要有议题和两位以上官员，轮次夹在 1 到 4 之间', () => {
  const state = emptyCourt()
  assert.throws(() => createCourtSession(state, { title: '  ' }), /议题/)
  assert.throws(() => createCourtSession(state, { title: '北境烽燧', officials: ['zhongshu'] }), /两位/)
  assert.throws(() => createCourtSession(state, { title: '北境烽燧', officials: ['zhongshu', 'nobody'] }), /无此官员/)
  const session = createCourtSession(state, { title: '北境烽燧', officials: ['zhongshu', 'menxia'], maxRounds: 9 })
  assert.equal(session.phase, 'running')
  assert.equal(session.round, 1)
  assert.equal(session.maxRounds, 4)
  assert.equal(state.sessions.length, 1)
})

test('逐官奏对按名单轮转，跑满轮次转为待散朝', () => {
  const state = emptyCourt()
  const session = createCourtSession(state, { title: '漕运亏空', officials: ['zhongshu', 'hubu'], maxRounds: 2 })
  const order = []
  for (let i = 0; i < 4; i += 1) {
    const speaker = nextSpeaker(session)
    assert.ok(speaker, `第 ${i + 1} 位应有奏对者`)
    order.push(speaker.official.id)
    appendStatement(session, { officialId: speaker.official.id, text: `${speaker.official.name}的奏对` })
  }
  assert.deepEqual(order, ['zhongshu', 'hubu', 'zhongshu', 'hubu'])
  assert.equal(session.round, 2)
  assert.equal(session.phase, 'ready')
  assert.equal(nextSpeaker(session), null, '轮次跑完不再指名')
  assert.throws(() => appendStatement(session, { officialId: 'zhongshu', text: '追加一句' }), /已完成奏对/)
  assert.equal(session.phase, 'ready')
})

test('上谕留痕，散朝后不可再下；纪要缺失时由门下省归拢', () => {
  const state = emptyCourt()
  const session = createCourtSession(state, { title: '六部扩编', officials: ['zhongshu', 'menxia'] })
  assert.throws(() => sayByEmperor(session, '  '), /上谕不能为空/)
  sayByEmperor(session, '  此事再议  ')
  assert.equal(session.emperorNotes[0].text, '此事再议')
  appendStatement(session, { officialId: 'zhongshu', text: '臣以为可缓行', mode: 'sim', error: '模型超时' })
  assert.equal(session.statements[0].mode, 'sim')
  assert.match(session.statements[0].error ?? '', /模型超时/)
  const summary = concludeCourt(session, {})
  assert.equal(summary.mode, 'local')
  assert.match(summary.text, /六部扩编/)
  assert.match(summary.text, /此事再议/)
  assert.match(summary.text, /门下省/)
  assert.throws(() => concludeCourt(session, {}), /已经散了/)
  assert.throws(() => sayByEmperor(session, '再补一句'), /已散朝/)
  const before = JSON.stringify(session)
  assert.throws(() => appendStatement(session, { officialId: 'hubu', text: '再议' }), /散朝/)
  assert.equal(JSON.stringify(session), before)
})

test('只接受本轮点名官员，未上殿或抢先发言均不更改朝议', () => {
  const session = createCourtSession(emptyCourt(), { title: '奏对顺序', officials: ['zhongshu', 'menxia'] })
  const before = JSON.stringify(session)
  for (const officialId of ['hubu', 'menxia']) {
    assert.throws(() => appendStatement(session, { officialId, text: '臣有一言' }), /点名不符/)
    assert.equal(JSON.stringify(session), before)
  }
})

test('朝议长议题、缘起、上谕、奏对和纪要完整保留', () => {
  const state = emptyCourt()
  const title = '议题'.repeat(80), prompt = '缘起'.repeat(1000), note = '上谕'.repeat(800)
  const session = createCourtSession(state, { title, prompt, officials: ['zhongshu', 'menxia'] })
  assert.deepEqual(session.topic, { title, prompt })
  assert.equal(sayByEmperor(session, note).text, note)
  const text = '奏对'.repeat(3000), error = '来源错误'.repeat(100)
  assert.equal(appendStatement(session, { officialId: 'zhongshu', text, error }).text, text)
  assert.equal(session.statements[0]!.error, error)
  const summary = '纪要'.repeat(4000)
  assert.equal(concludeCourt(session, { summary, mode: 'llm' }).text, summary)
})

test('奏对提示词带上人设、议题与上谕，无字数上限', () => {
  const state = emptyCourt()
  const session = createCourtSession(state, { title: '北境烽燧预算', prompt: '边耗日增', officials: ['zhongshu', 'hubu'] })
  const speaker = nextSpeaker(session)
  assert.ok(speaker)
  const prompt = buildPrompt(session, speaker.official)
  assert.match(prompt, /中书令/)
  assert.match(prompt, /北境烽燧预算/)
  assert.doesNotMatch(prompt, /\d+\s*字以内/)
  const summaryPrompt = buildSummaryPrompt(session)
  assert.match(summaryPrompt, /归拢/)
  assert.doesNotMatch(summaryPrompt, /\d+\s*字以内/)
})

test('无模型时给出确定性奏对与可复制纪要', () => {
  const state = emptyCourt()
  const session = createCourtSession(state, { title: '朝报增开海贸', officials: ['zhongshu', 'menxia'] })
  const speaker = nextSpeaker(session)
  assert.ok(speaker)
  sayByEmperor(session, '准卿所奏')
  const text = simulateStatement(session, speaker.official)
  assert.ok(text.length > 8)
  assert.match(text, /皇上既已垂示/)
  appendStatement(session, { officialId: speaker.official.id, text, mode: 'sim' })
  concludeCourt(session, { summary: '', mode: 'local' })
  const markdown = courtMarkdown(session)
  assert.match(markdown, /# 朝堂议政 · 朝报增开海贸/)
  assert.match(markdown, /## 奏对/)
  assert.match(markdown, /## 上谕/)
  assert.match(markdown, /## 散朝纪要/)
})

test('对外视图带名册、站位、默认上殿名单与最近场次', () => {
  const state = emptyCourt()
  createCourtSession(state, { title: '北境烽燧', officials: ['zhongshu', 'menxia'] })
  const view = courtView(state)
  assert.equal(view.roster.length, 13)
  assert.deepEqual(view.defaults, ['zhongshu', 'menxia', 'shangshu', 'hubu', 'libu', 'bingbu'])
  assert.equal(Object.keys(view.positions).length, 13)
  assert.ok(['taishi', 'yushi', 'hanlin'].every(id => view.roster.some(o => o.id === id)))
  assert.equal(view.sessions.length, 1)
  assert.equal(view.session?.topic.title, '北境烽燧')
  assert.equal(view.maxRounds, 2)
})

function mixedCourt() {
  const state = emptyCourt()
  const session = createCourtSession(state, {
    title: '来源透明', officials: ['zhongshu', 'menxia'], maxRounds: 2,
  })
  appendStatement(session, { officialId: 'zhongshu', text: '真实建议先核账', mode: 'llm' })
  appendStatement(session, { officialId: 'menxia', text: '模拟建议先实勘', mode: 'sim' })
  appendStatement(session, { officialId: 'zhongshu', text: '超时后的模拟建议', mode: 'sim', error: '模型超时' })
  appendStatement(session, { officialId: 'menxia', text: '失败的模型残留', mode: 'llm', error: '模型流中断' })
  return { state, session }
}

test('场次摘要按逐条来源计数，失败模型不计真实成功，保留旧字段与纪要来源', () => {
  const { state, session } = mixedCourt()
  const before = JSON.stringify(session)
  const summary = courtSummary(session)
  assert.deepEqual(summary.statementCounts, { llm: 1, sim: 2, error: 2 })
  assert.equal(summary.summary, null)
  assert.equal(summary.statements, 4)
  assert.equal(summary.mode, 'llm', '旧 mode 字段继续保留最后一条发言的值')
  assert.equal(summary.hasSummary, false)
  assert.equal(JSON.stringify(session), before, '来源投影不得改写原始证据')
  concludeCourt(session, { summary: '真实模型生成的讨论纪要', mode: 'llm' })
  assert.deepEqual(courtView(state).sessions[0].summary, { mode: 'llm' })
  assert.equal(courtSummary(session).hasSummary, true)
})

test('未发言场次的来源计数为零，本地与自定义纪要 mode 不被最后一次发言覆盖', () => {
  const session = createCourtSession(emptyCourt(), { title: '空场次', officials: ['zhongshu', 'menxia'] })
  assert.deepEqual(courtSummary(session).statementCounts, { llm: 0, sim: 0, error: 0 })
  concludeCourt(session)
  assert.deepEqual(courtSummary(session).summary, { mode: 'local' })
  const { session: custom } = mixedCourt()
  concludeCourt(custom, { summary: '旧来源值仍可读取', mode: 'legacy-source' })
  assert.deepEqual(courtSummary(custom).summary, { mode: 'legacy-source' })
  assert.match(courtMarkdown(custom), /纪要来源.*legacy-source/)
})

function assertStatementSources(text: string) {
  assert.match(text, /真实模型奏对.*mode=llm.*真实建议先核账/)
  assert.match(text, /拟对.*mode=sim.*模拟建议先实勘/)
  assert.match(text, /拟对.*mode=sim.*错误：模型超时.*超时后的模拟建议/)
  assert.match(text, /模型奏对错误.*mode=llm.*错误：模型流中断.*失败的模型残留/)
}

test('两类模型提示词逐条标明真实、拟对及错误，不把模拟输入当成已发生的真实交付', () => {
  const { session } = mixedCourt()
  const official = court.rosterOf('zhongshu')
  assert.ok(official)
  for (const prompt of [buildPrompt(session, official), buildSummaryPrompt(session)]) {
    assertStatementSources(prompt)
    assert.match(prompt, /拟对.*不代表已发生的真实模型发言/)
    assert.match(prompt, /错误.*不得.*成功/)
    assert.match(prompt, /不代表.*真实模型交付/)
  }
})

test('Markdown 逐条保留来源和错误，模型纪要也不能抹掉模拟证据边界', () => {
  const { session } = mixedCourt()
  concludeCourt(session, { summary: '各方已达成一致', mode: 'llm' })
  const markdown = courtMarkdown(session)
  // 每个段落单独验证，避免一个来源标签误覆盖所有发言。
  const paragraphs = markdown.split('**').filter(text => text.includes('mode='))
  assert.equal(paragraphs.length, 4)
  assertStatementSources(paragraphs.map(text => text.replace(/\n+/g, ' ')).join('\n'))
  assert.match(markdown, /纪要来源.*真实模型.*mode=llm/)
  assert.match(markdown, /不代表.*真实模型交付/)
  assert.equal(session.summary?.mode, 'llm')
})

test('模拟纪要与旧 fallback 入口逐条标来源及错误，自动降级纪要保留 local mode', () => {
  const { session } = mixedCourt()
  assert.equal(typeof court.simulateSummary, 'function', '提供 simulateSummary，同时兼容旧 fallbackSummary')
  const text = court.simulateSummary(session)
  assertStatementSources(text)
  assert.match(text, /本地归拢/)
  assert.match(text, /不代表.*真实模型交付/)
  assert.equal(text, fallbackSummary(session))
  const summary = concludeCourt(session, { summary: '', mode: 'llm' })
  assert.equal(summary.mode, 'local')
  assert.equal(summary.text, text)
  assert.match(courtMarkdown(session), /纪要来源.*本地归拢.*mode=local/)
})
