import { test } from 'node:test'
import assert from 'node:assert/strict'
import { collectMorning, decodeEntities, parseFeed, morningView, MORNING_PER_CAT } from '../src/morning.ts'

const RSS = `<?xml version="1.0"?><rss version="2.0"><channel><title>样例</title>
<item><title>北境 &amp;amp; 漕运</title><link>https://example.com/a</link>
<pubDate>Tue, 03 Jun 2025 10:00:00 GMT</pubDate><description><![CDATA[<p>甲 &amp; 乙</p>]]></description></item>
<item><title>第二条</title><link>https://example.com/b</link>
<pubDate>Mon, 02 Jun 2025 08:00:00 GMT</pubDate><description>摘要二</description></item>
</channel></rss>`

const ATOM = `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><title>原子</title>
<entry><title>原子条目</title><link href="https://example.com/c"/><updated>2025-06-04T09:00:00Z</updated><summary>原子摘要</summary></entry>
</feed>`

const source = (name: string, cat: string) => ({ name, url: `https://feed.test/${cat}`, cat })

test('Atom 多链接跳过 self 和 enclosure，选择文章 alternate', () => {
  const parsed = parseFeed(`<feed><entry><title>文章</title>
    <link rel="self" href="https://example.com/feed.xml"/>
    <link href="https://example.com/audio.mp3" rel="enclosure"/>
    <link href="https://example.com/article" rel="alternate"/>
  </entry></feed>`)
  assert.equal(parsed.items[0].link, 'https://example.com/article')
})

test('朝报原文链接仅接收 HTTP(S)，脚本协议不能进入页面', () => {
  const parsed = parseFeed('<feed><entry><title>测试</title><link href="javascript:alert(1)"/></entry></feed>')
  assert.equal(parsed.items[0].link, null)
})

test('解析 RSS 与 Atom，解码二次转义并清洗标签', () => {
  const rss = parseFeed(RSS, { source: source('样例源', 'politics'), now: Date.parse('2025-06-05T00:00:00Z') })
  assert.equal(rss.format, 'rss')
  assert.equal(rss.items.length, 2)
  assert.equal(rss.items[0].title, '北境 & 漕运')
  assert.equal(rss.items[0].summary, '甲 & 乙')
  assert.equal(rss.items[0].link, 'https://example.com/a')
  assert.equal(rss.items[0].publishedAt, '2025-06-03T10:00:00.000Z')
  assert.equal(rss.items[0].cat, 'politics')
  const atom = parseFeed(ATOM, { source: source('原子源', 'ai') })
  assert.equal(atom.format, 'atom')
  assert.equal(atom.items[0].link, 'https://example.com/c')
  assert.equal(atom.items[0].title, '原子条目')
  assert.equal(decodeEntities('&amp;lt;b&amp;gt;'), '<b>')
})

test('空响应、HTML 落地页与无条目都要报错，交给源健康表', () => {
  assert.throws(() => parseFeed(''), /空响应/)
  assert.throws(() => parseFeed('<!doctype html><html><body>404</body></html>'), /HTML 页面/)
  assert.throws(() => parseFeed('<rss><channel><title>空</title></channel></rss>'), /没有条目/)
})

test('采集按并发抓取、按时效排序、按链接去重并限每类条数', async () => {
  const many = Array.from({ length: 9 }, (_, i) => `<item><title>条目 ${i}</title><link>https://example.com/dup</link>
    <pubDate>Wed, 0${(i % 9) + 1} Jun 2025 0${i % 9}:00:00 GMT</pubDate></item>`).join('')
  const fetchImpl = async (url: string) => {
    if (url.endsWith('/ai')) return { ok: true, status: 200, text: async () => `<rss><channel>${many}</channel></rss>` }
    if (url.endsWith('/economy')) return { ok: false, status: 404, text: async () => 'not found' }
    return { ok: true, status: 200, text: async () => RSS }
  }
  const data = await collectMorning({
    sources: [source('甲', 'ai'), source('乙', 'politics'), source('丙', 'economy')],
    fetchImpl, now: Date.parse('2025-06-10T00:00:00Z'), perCat: 4, concurrency: 2,
  })
  assert.equal(data.status, 'partial', '空源计入失败，整体为部分可用')
  assert.equal(data.stats.ok, 2)
  assert.equal(data.stats.failed, 1)
  assert.equal(data.items?.length, 3, '同链接只留一条')
  assert.ok((data.items?.length ?? 0) > 0)
  const ai = data.categories.find(cat => cat.id === 'ai')
  assert.ok(ai, '有失败源仍保留该分类')
  assert.ok(ai.items.length <= Math.min(MORNING_PER_CAT, 4))
  const politics = data.categories.find(cat => cat.id === 'politics')
  assert.equal(politics?.items.length, 2)
  assert.equal(data.sources.length, 3)
  assert.ok(data.sources.filter(item => item.ok).every(item => item.format === 'rss'))
})

test('网络异常与超时记为失败并附原因，不抛出', async () => {
  const fetchImpl = async (url: string) => {
    if (url.endsWith('/ai')) {
      const error = new Error('timed out')
      error.name = 'TimeoutError'
      throw error
    }
    return { ok: false, status: 503, text: async () => 'down' }
  }
  const data = await collectMorning({
    sources: [source('甲', 'ai'), source('乙', 'politics')], fetchImpl, timeoutMs: 10, now: Date.parse('2025-06-10T00:00:00Z'),
  })
  assert.equal(data.status, 'failed')
  assert.equal(data.stats.total, 0)
  const reasons = data.sources.map(item => item.error ?? '')
  assert.ok(reasons.some(reason => /超时/.test(reason)))
  assert.ok(reasons.some(reason => /HTTP 503/.test(reason)))
})

test('无 fetch 的宿主明确报告不可采集', async () => {
  const saved = globalThis.fetch
  // 模拟没有 fetch 的宿主：不留下真实网络调用。
  ;(globalThis as any).fetch = undefined
  try {
    const data = await collectMorning({ sources: [source('甲', 'ai')] })
    assert.equal(data.status, 'failed')
    assert.equal(data.error, 'fetch_unavailable')
  } finally { globalThis.fetch = saved }
})

test('缓存视图给出时效、陈旧标记与空态', () => {
  const now = Date.parse('2025-06-10T02:00:00Z')
  const empty = morningView(null, now)
  assert.equal(empty.status, 'never')
  assert.equal(empty.empty, true)
  assert.equal(empty.stale, true)
  assert.equal(empty.ageSec, null)
  const cached = morningView({
    generatedAt: '2025-06-09T23:00:00.000Z', status: 'ok', categories: [], sources: [],
    stats: { total: 0, ok: 0, failed: 0 }, items: [],
  }, now)
  assert.equal(cached.ageSec, 10800)
  assert.equal(cached.stale, true, '超过两小时视为陈旧')
  assert.equal(cached.refreshMinutes, 120)
  assert.equal(cached.cats.length, 4)
})

test('朝报计数区分采集、可见和缓存截断，分类数字对应实际可见条目', async () => {
  const many = Array.from({ length: 60 }, (_, i) => `<item><title>条${i}</title><link>https://example.com/${i}</link></item>`).join('')
  const data = await collectMorning({ sources: [source('甲', 'ai')], perCat: 4,
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => `<rss>${many}</rss>` }),
  })
  assert.equal(data.stats.captured, 60)
  assert.equal(data.stats.displayed, data.items!.length)
  assert.equal(data.stats.byCat!.ai, data.items!.filter(i => i.cat === 'ai').length)
  const capped = await collectMorning({
    sources: Array.from({ length: 5 }, (_, i) => ({ name: `源${i}`, cat: 'ai', url: `https://example.com/feed/${i}` })),
    fetchImpl: async url => ({ ok: true, status: 200, text: async () => `<rss>${Array.from({ length: 60 }, (_, i) =>
      `<item><title>${url}-${i}</title><link>${url}/article/${i}</link></item>`).join('')}</rss>` }),
  })
  assert.equal(capped.stats.captured, 300)
  assert.equal(capped.stats.displayed, 240)
  assert.equal(capped.stats.truncated, 60)
  assert.equal(capped.stats.byCat!.ai, 240)
})
