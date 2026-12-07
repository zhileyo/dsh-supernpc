import { createHash } from 'node:crypto'

export interface ResearchConfig { allowedOrigins: string[]; maxBytes?: number; fetch?: typeof fetch }
export interface ResearchSource { id: string; url: string; fetchedAt: string; hash: string; body: string }
export const defaultResearchOrigins: readonly string[] = Object.freeze([
  'https://nodejs.org', 'https://www.typescriptlang.org', 'https://docs.npmjs.com', 'https://registry.npmjs.org',
  'https://api-docs.deepseek.com', 'https://github.com', 'https://raw.githubusercontent.com',
  'https://developer.mozilla.org', 'https://react.dev', 'https://vite.dev',
])

/** 仅访问管理员固定 HTTPS 来源；每次重定向重新核对，拒绝隐式跨站及无界正文。 */
export async function researchSources(urls: string[], config: ResearchConfig | undefined, signal: AbortSignal): Promise<ResearchSource[]> {
  if (!Array.isArray(urls) || !urls.length || urls.length > 5 || urls.some(url => typeof url !== 'string')) throw new Error('资料读取需要一到五个 HTTPS 地址')
  config ??= { allowedOrigins: [...defaultResearchOrigins] }
  if (!config?.allowedOrigins.length) throw new Error('只读研究缺少宿主固定来源授权')
  const allowed = new Set(config.allowedOrigins.map(origin => {
    const url = new URL(origin)
    if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new Error('研究来源必须为固定 HTTPS origin')
    return url.origin
  }))
  const sources: ResearchSource[] = []
  for (const address of urls) {
    let url = new URL(address), response: Response | undefined
    for (let redirects = 0; redirects <= 3; redirects++) {
      if (url.protocol !== 'https:' || url.username || url.password || !allowed.has(url.origin)) throw new Error('研究 URL 不在宿主授权来源内')
      response = await (config.fetch ?? fetch)(url, { signal, redirect: 'manual', credentials: 'omit', headers: { accept: 'text/plain,text/html,application/json' } })
      if (![301, 302, 303, 307, 308].includes(response.status)) break
      const location = response.headers.get('location')
      await response.body?.cancel()
      if (!location || redirects === 3) throw new Error('研究来源重定向未收敛')
      url = new URL(location, url)
    }
    if (!response?.ok || !response.body) throw new Error(`研究来源不可读：${response?.status}`)
    if (!/^(text\/|application\/json)/i.test(response.headers.get('content-type') ?? '')) {
      await response.body.cancel()
      throw new Error('研究来源必须提供文本正文')
    }
    const reader = response.body.getReader(), chunks: Uint8Array[] = []
    let size = 0
    try {
      while (true) {
        signal.throwIfAborted()
        const next = await reader.read()
        if (next.done) break
        size += next.value.byteLength
        if (size > (config.maxBytes ?? 256_000)) throw new Error('研究来源超过正文容量')
        chunks.push(next.value)
      }
    } finally { await reader.cancel(); reader.releaseLock() }
    const body = Buffer.concat(chunks).toString('utf8')
    if (!body.trim()) throw new Error('研究来源正文为空')
    const hash = createHash('sha256').update(body).digest('hex')
    sources.push({ id: `source:${hash}`, url: url.href, fetchedAt: new Date().toISOString(), hash, body })
  }
  return sources
}

export function validateResearch(value: unknown, sources: ResearchSource[]) {
  const result = value as { claims?: { sourceId: string; quote: string; version: string }[] }
  if (!result || !Array.isArray(result.claims) || !result.claims.length) throw new Error('研究必须提供逐项版本及原文引用')
  for (const claim of result.claims) {
    const source = sources.find(s => s.id === claim.sourceId)
    if (!source || typeof claim.quote !== 'string' || claim.quote.trim().length < 8
      || !source.body.includes(claim.quote) || typeof claim.version !== 'string' || !claim.version.trim()
      || !claim.quote.includes(claim.version)) throw new Error('研究引用未绑定来源正文或版本')
  }
  return result
}
