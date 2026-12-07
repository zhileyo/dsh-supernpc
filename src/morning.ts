/**
 * 天下要闻（朝报）采集：抓 RSS/Atom → 落缓存 → 界面读缓存。
 *
 * 设计取舍与源项目一致：零依赖最小解析；单源超时 + 全局限并发；
 * 每个源的成败都记进健康表（国内不少 feed 早已 404，假装抓到比抓不到更糟）。
 * 唯一的可替换依赖是 fetchImpl，测试注入假实现，运行期用全局 fetch。
 */

export interface MorningSource { name: string; url: string; cat: string }
export interface LegacySource { name: string; url: string; ok: boolean; note: string }
export interface MorningItem {
  title: string
  link: string | null
  publishedAt: string | null
  summary: string
  source: string
  sourceUrl: string | null
  cat: string
  fetchedAt: string
}
export interface SourceHealth {
  name: string
  url: string
  cat: string
  ok: boolean
  count: number
  format: string | null
  ms: number
  error: string | null
  at: string
}
export interface MorningData {
  generatedAt: string | null
  status: 'ok' | 'partial' | 'failed' | 'never'
  categories: { id: string; items: MorningItem[]; total: number }[]
  sources: SourceHealth[]
  stats: { total: number; ok: number; failed: number; byCat?: Record<string, number>; captured?: number; displayed?: number; truncated?: number }
  lastAttemptAt?: string | null
  lastGoodContent?: { generatedAt: string | null; categories: MorningData['categories']; items: MorningItem[]; stats: MorningData['stats'] }
  items?: MorningItem[]
  error?: string
  note?: string
}
export type FetchLike = (url: string, init: { headers: Record<string, string>; signal: AbortSignal }) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>

export const MORNING_REFRESH_MIN = 120
export const MORNING_TIMEOUT_MS = 8000
export const MORNING_PER_CAT = 6
export const MORNING_CACHE_CAP = 240
export const MORNING_CONCURRENCY = 4
export const MORNING_STALE_SEC = 2 * 60 * 60

export const MORNING_CATS = [
  { id: 'politics', name: '政治', emoji: '🏛️', color: '#6a9eff' },
  { id: 'military', name: '军事', emoji: '⚔️', color: '#ff5270' },
  { id: 'economy', name: '经济', emoji: '💹', color: '#2ecc8a' },
  { id: 'ai', name: 'AI大模型', emoji: '🤖', color: '#a07aff' },
]

/** 逐个实测过的源表；原项目 8 个源已失效，见 LEGACY_MORNING_SOURCES。 */
export const LIVE_SOURCES: MorningSource[] = [
  { name: '新华网·时政', url: 'http://www.xinhuanet.com/politics/news_politics.xml', cat: 'politics' },
  { name: '人民网·时政', url: 'http://www.people.com.cn/rss/politics.xml', cat: 'politics' },
  { name: '中国新闻网·滚动', url: 'https://www.chinanews.com.cn/rss/scroll-news.xml', cat: 'politics' },
  { name: '中国军网·要闻', url: 'http://www.81.cn/rss.xml', cat: 'military' },
  { name: 'IT之家', url: 'https://www.ithome.com/rss/', cat: 'economy' },
  { name: '开源中国·资讯', url: 'https://www.oschina.net/news/rss', cat: 'economy' },
  { name: 'InfoQ 中文', url: 'https://www.infoq.cn/feed', cat: 'economy' },
  { name: '量子位', url: 'https://www.qbitai.com/feed', cat: 'ai' },
  { name: 'OpenAI News', url: 'https://openai.com/news/rss.xml', cat: 'ai' },
  { name: 'Solidot', url: 'https://www.solidot.org/index.rss', cat: 'ai' },
  { name: '少数派', url: 'https://sspai.com/feed', cat: 'ai' },
]

/** 原源表实测定论：留档说明为什么不再采集。 */
export const LEGACY_MORNING_SOURCES: LegacySource[] = [
  { name: '新华社·时政', url: 'http://www.xinhuanet.com/politics/news_politics.xml', ok: true, note: '仍在用（同 LIVE 第 1 条）' },
  { name: '人民网·时政', url: 'http://www.people.com.cn/rss/politics.xml', ok: true, note: '仍在用（同 LIVE 第 2 条）' },
  { name: '参考消息', url: 'http://www.cankaoxiaoxi.com/rss.xml', ok: false, note: 'HTTP 404' },
  { name: '国防时报', url: 'http://www.guofangshi.com/rss.xml', ok: false, note: '域名已不存在' },
  { name: '环球军事', url: 'http://mil.huanqiu.com/rss.xml', ok: false, note: 'HTTP 404' },
  { name: '中国军网', url: 'http://www.81.cn/rss.xml', ok: true, note: '仍在用（同 LIVE 第 4 条）' },
  { name: '第一财经', url: 'https://www.yicai.com/rss/news.xml', ok: false, note: 'HTTP 404' },
  { name: '华尔街见闻', url: 'https://dedicated.wallstreetcn.com/rss.xml', ok: false, note: '超时/改为 HTML 页' },
  { name: '财新网', url: 'https://www.caixin.com/rss/all.xml', ok: false, note: '连接被拒绝' },
  { name: '机器之心', url: 'https://www.jiqizhixin.com/rss', ok: false, note: '返回 HTML 落地页（RSS 已下线）' },
  { name: '量子位', url: 'https://www.qbitai.com/feed', ok: true, note: '仍在用（同 LIVE 第 8 条）' },
  { name: 'Hugging Face Blog', url: 'https://huggingface.co/blog/feed.xml', ok: false, note: '网络不可达' },
]

const ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  ldquo: '“', rdquo: '”', mdash: '—', hellip: '…',
}

function safeChar(code: number): string {
  try { return String.fromCodePoint(code) } catch { return '' }
}

function decodeOnce(text: string): string {
  return text
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) => safeChar(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => safeChar(parseInt(dec, 10)))
    .replace(/&([a-zA-Z]+);/g, (whole, name: string) => ENTITIES[name] ?? whole)
}

/** 两遍解码：源里常见 `&amp;gt;` 这种二次转义。 */
export function decodeEntities(text: unknown): string {
  if (typeof text !== 'string' || !text) return ''
  return decodeOnce(decodeOnce(text))
}

function stripTags(html: unknown): string {
  return decodeEntities(String(html ?? '').replace(/<[^>]*>/g, ' '))
    .replace(/\s*点击查看原文\s*>?\s*/g, ' ')
    .replace(/\s*(阅读原文|查看全文)\s*$/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function pickTag(block: string, names: string[]): string {
  for (const name of names) {
    const match = block.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, 'i'))
    if (match) return decodeEntities(match[1]).trim()
  }
  return ''
}

function pickLink(block: string): string {
  const plain = block.match(/<link(?:\s[^>]*)?>([\s\S]*?)<\/link>/i)
  if (plain && /^\s*https?:/i.test(decodeEntities(plain[1]))) return decodeEntities(plain[1]).trim()
  for (const tag of block.match(/<link\b[^>]*>/gi) ?? []) {
    const rel = tag.match(/\brel=["']([^"']+)["']/i)?.[1]
    if (rel && rel.toLowerCase() !== 'alternate') continue
    const href = tag.match(/\bhref=["']([^"']+)["']/i)
    if (href && /^\s*https?:\/\//i.test(decodeEntities(href[1]))) return decodeEntities(href[1]).trim()
  }
  const guid = block.match(/<guid(?:\s[^>]*)?>([\s\S]*?)<\/guid>/i)
  if (guid && /^\s*https?:/i.test(decodeEntities(guid[1]))) return decodeEntities(guid[1]).trim()
  return ''
}

function toIso(value: unknown): string | null {
  const text = String(value ?? '').trim()
  if (!text) return null
  const ms = Date.parse(text)
  return Number.isNaN(ms) ? null : new Date(ms).toISOString()
}

/** 解析一份 feed；失败抛错，让源健康表记下原因。 */
export function parseFeed(xml: unknown, options: { source?: MorningSource; now?: number } = {}): { items: MorningItem[]; format: 'rss' | 'atom' } {
  const { source, now = Date.now() } = options
  const body = typeof xml === 'string' ? xml : ''
  if (!body.trim()) throw new Error('空响应')
  if (/<html[\s>]/i.test(body.slice(0, 400)) && !/<item[\s>]/i.test(body) && !/<entry[\s>]/i.test(body)) {
    throw new Error('返回的是 HTML 页面，不是 feed')
  }
  const isAtom = /<feed[\s>]/i.test(body.slice(0, 800))
  const blocks = isAtom ? body.match(/<entry[\s>][\s\S]*?<\/entry>/gi) ?? [] : body.match(/<item[\s>][\s\S]*?<\/item>/gi) ?? []
  if (blocks.length === 0) throw new Error('没有条目（item/entry 均为空）')
  const items: MorningItem[] = []
  for (const block of blocks.slice(0, 60)) {
    const title = stripTags(pickTag(block, ['title']))
    if (!title) continue
    const publishedRaw = pickTag(block, ['pubDate', 'published', 'updated', 'dc:date', 'date']) || pickTag(block, ['lastBuildDate'])
    items.push({
      title: title.slice(0, 180),
      link: pickLink(block) || null,
      publishedAt: toIso(publishedRaw),
      summary: stripTags(pickTag(block, ['description', 'summary', 'content:encoded', 'content'])).slice(0, 160),
      source: source?.name ?? '?',
      sourceUrl: source?.url ?? null,
      cat: source?.cat ?? 'politics',
      fetchedAt: new Date(now).toISOString(),
    })
  }
  if (items.length === 0) throw new Error('条目都缺标题')
  return { items, format: isAtom ? 'atom' : 'rss' }
}

async function fetchOne(source: MorningSource, options: { fetchImpl: FetchLike; timeoutMs: number; now: number }): Promise<{ health: SourceHealth; items: MorningItem[] }> {
  const { fetchImpl, timeoutMs, now } = options
  const started = Date.now()
  const signal = AbortSignal.timeout(timeoutMs)
  try {
    const response = await fetchImpl(source.url, {
      headers: {
        'user-agent': 'Mozilla/5.0 (compatible; dsh-supernpc; +https://github.com/cft0808/edict)',
        accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml, */*',
      },
      signal,
    })
    if (!response.ok) throw new Error(`HTTP ${response.status || '?'}`)
    const parsed = parseFeed(await response.text(), { source, now })
    return {
      health: { name: source.name, url: source.url, cat: source.cat, ok: true, count: parsed.items.length, format: parsed.format, ms: Date.now() - started, error: null, at: new Date(now).toISOString() },
      items: parsed.items,
    }
  } catch (error) {
    const name = (error as Error)?.name
    const message = name === 'TimeoutError' || name === 'AbortError' ? `超时（${timeoutMs}ms）` : (error as Error)?.message ?? String(error)
    return {
      health: { name: source.name, url: source.url, cat: source.cat, ok: false, count: 0, format: null, ms: Date.now() - started, error: String(message).slice(0, 160), at: new Date(now).toISOString() },
      items: [],
    }
  }
}

export interface CollectOptions {
  signal?: AbortSignal
  sources?: MorningSource[]
  fetchImpl?: FetchLike
  timeoutMs?: number
  perCat?: number
  concurrency?: number
  now?: number
}

/** 抓一轮，返回可直接落缓存的对象。 */
export async function collectMorning(options: CollectOptions = {}): Promise<MorningData> {
  const {
    sources = LIVE_SOURCES, timeoutMs = MORNING_TIMEOUT_MS, perCat = MORNING_PER_CAT,
    concurrency = MORNING_CONCURRENCY, now = Date.now(),
  } = options
  const fetchImpl = options.fetchImpl ?? (globalThis.fetch as unknown as FetchLike | undefined)
  if (typeof fetchImpl !== 'function') {
    return {
      generatedAt: new Date(now).toISOString(), status: 'failed', categories: [], sources: [],
      stats: { total: 0, ok: 0, failed: sources.length }, error: 'fetch_unavailable',
      note: '当前宿主没有可用的 fetch，朝报暂不可采集',
    }
  }
  const results: { health: SourceHealth; items: MorningItem[] }[] = []
  for (let i = 0; i < sources.length; i += concurrency) {
    options.signal?.throwIfAborted()
    const cancellableFetch: FetchLike = (url, init) => fetchImpl(url, {
      ...init, signal: options.signal ? AbortSignal.any([options.signal, init.signal]) : init.signal,
    })
    results.push(...await Promise.all(sources.slice(i, i + concurrency).map(source => fetchOne(source, { fetchImpl: cancellableFetch, timeoutMs, now }))))
  }
  options.signal?.throwIfAborted()
  const seen = new Set<string>()
  const unique: MorningItem[] = []
  for (const item of results.flatMap(r => r.items).sort((a, b) => (b.publishedAt ?? '').localeCompare(a.publishedAt ?? ''))) {
    const key = (item.link ?? item.title).toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    unique.push(item)
  }
  const catOrder = MORNING_CATS.map(cat => cat.id)
  const categories = catOrder
    .map(id => ({ id, items: unique.filter(item => item.cat === id).slice(0, perCat), total: unique.filter(item => item.cat === id).length }))
    .filter(cat => cat.total > 0 || sources.some(source => source.cat === cat.id))
  const ok = results.filter(r => r.health.ok).length
  const status = ok === sources.length ? 'ok' : ok === 0 ? 'failed' : 'partial'
  const items = unique.slice(0, MORNING_CACHE_CAP)
  return {
    generatedAt: new Date(now).toISOString(), status, categories, sources: results.map(r => r.health),
    stats: { total: items.length, captured: unique.length, displayed: items.length, truncated: unique.length - items.length,
      ok, failed: sources.length - ok, byCat: Object.fromEntries(catOrder.map(id => [id, items.filter(item => item.cat === id).length])) },
    items,
  }
}
/** 最新健康始终来自本次尝试；全源失败只沿用此前成功正文及其采集时刻。 */
export function mergeMorning(previous: MorningData | null, incoming: MorningData): MorningData {
  const content = incoming.status === 'ok' || incoming.status === 'partial'
    ? { generatedAt: incoming.generatedAt, categories: incoming.categories, items: incoming.items ?? [], stats: incoming.stats }
    : previous?.lastGoodContent ?? (previous && ['ok', 'partial'].includes(previous.status)
      ? { generatedAt: previous.generatedAt, categories: previous.categories, items: previous.items ?? [], stats: previous.stats } : undefined)
  return {
    ...incoming, lastAttemptAt: incoming.generatedAt, lastGoodContent: content,
    ...(incoming.status === 'failed' && content ? {
      generatedAt: content.generatedAt, categories: content.categories, items: content.items,
      stats: { ...content.stats, ok: incoming.stats.ok, failed: incoming.stats.failed },
      note: '本次采集失败，显示上次成功朝报；源健康为本次尝试结果',
    } : {}),
  }
}

export interface MorningView {
  status: MorningData['status']
  generatedAt: string | null
  ageSec: number | null
  stale: boolean
  stats: MorningData['stats']
  categories: MorningData['categories']
  sources: SourceHealth[]
  items: MorningItem[]
  legacy: LegacySource[]
  cats: typeof MORNING_CATS
  refreshMinutes: number
  empty: boolean
  lastAttemptAt: string | null
  note: string | null
}

/** 缓存视图：带 ageSec / stale，界面据此提示该刷新了。 */
export function morningView(cache: MorningData | null, now = Date.now()): MorningView {
  const data = cache ?? { generatedAt: null, status: 'never' as const, categories: [], sources: [], stats: { total: 0, ok: 0, failed: 0 } }
  const generated = data.generatedAt ? Date.parse(data.generatedAt) : null
  const ageSec = generated ? Math.max(0, Math.round((now - generated) / 1000)) : null
  return {
    status: data.status,
    generatedAt: data.generatedAt,
    ageSec,
    stale: ageSec === null ? true : ageSec > MORNING_STALE_SEC,
    stats: data.stats,
    categories: data.categories,
    sources: data.sources,
    items: data.items ?? [],
    legacy: LEGACY_MORNING_SOURCES,
    cats: MORNING_CATS,
    refreshMinutes: MORNING_REFRESH_MIN,
    empty: !data.generatedAt,
    lastAttemptAt: data.lastAttemptAt ?? data.generatedAt,
    note: data.note ?? null,
  }
}
