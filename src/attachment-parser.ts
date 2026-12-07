import { createHash } from 'node:crypto'
import type { FileAttachmentRef } from '@deepseek-ai/dsh-attachment'

export interface AttachmentSource {
  readonly sessionId: string
  readonly messageId: string
}
export interface PdfParserIdentity {
  readonly id: string
  readonly version: string
  readonly configurationSha256: string
}
export interface PdfParseBinding {
  readonly source: AttachmentSource
  readonly ref: Readonly<FileAttachmentRef>
  readonly rawSha256: string
  readonly parser: PdfParserIdentity
}
export interface PdfPage {
  readonly page: number
  readonly text: string
}
export interface PdfParseResult {
  readonly binding: PdfParseBinding
  readonly pageCount: number
  readonly pages: readonly PdfPage[]
}
export interface PdfParseLimits {
  readonly maxPages: number
  readonly maxOutputBytes: number
  readonly timeoutMs: number
}
export type PdfParserConfiguration = null | boolean | number | string
  | readonly PdfParserConfiguration[] | { readonly [key: string]: PdfParserConfiguration }
export interface PdfParseRequest {
  readonly binding: PdfParseBinding
  readonly data: Uint8Array
  readonly limits: PdfParseLimits
  readonly signal: AbortSignal
  readonly configuration: PdfParserConfiguration
}
/** Administrator-owned offline capability; must cooperate with signal and limits.
 * Use request.configuration, not a mutable external configuration.
 * No path/URL is provided. This is not an OS sandbox for the trusted implementation. */
export interface TrustedLocalPdfParser {
  readonly trust: 'host-trusted'
  readonly mode: 'local'
  readonly id: string
  readonly version: string
  readonly configuration: unknown
  parse(request: PdfParseRequest): Promise<PdfParseResult>
}

export const pdfHardLimits: PdfParseLimits = Object.freeze({ maxPages: 128, maxOutputBytes: 256 * 1024, timeoutMs: 30_000 })
const pdfDefaults: PdfParseLimits = { maxPages: 32, maxOutputBytes: 64 * 1024, timeoutMs: 10_000 }
const digest = (data: string) => createHash('sha256').update(data).digest('hex')
function fail(): never { throw new Error('停办：附件PDF解析合同、输出或能力无效') }

export function resolvePdfLimits(value: Partial<PdfParseLimits> = {}): PdfParseLimits {
  const limits = { ...pdfDefaults, ...value }
  for (const key of Object.keys(pdfHardLimits) as (keyof PdfParseLimits)[]) {
    if (!Number.isSafeInteger(limits[key]) || limits[key] < 1 || limits[key] > pdfHardLimits[key]) fail()
  }
  return Object.freeze(limits)
}

function canonicalConfiguration(value: unknown, depth = 0): string {
  if (depth > 8) fail()
  let result: string
  if (value === null || typeof value === 'boolean' || typeof value === 'number' && Number.isFinite(value)) result = JSON.stringify(value)
  else if (typeof value === 'string' && value.length <= 8192) result = JSON.stringify(value)
  else if (Array.isArray(value) && value.length <= 128) {
    result = `[${Array.from(value, item => canonicalConfiguration(item, depth + 1)).join(',')}]`
  } else if (typeof value === 'object' && value !== null && Object.getPrototypeOf(value) === Object.prototype) {
    const keys = Object.keys(value).sort()
    if (keys.length > 128) fail()
    result = `{${keys.map(key => `${canonicalConfiguration(key, depth + 1)}:${canonicalConfiguration((value as Record<string, unknown>)[key], depth + 1)}`).join(',')}}`
  } else fail()
  if (Buffer.byteLength(result) > 8192) fail()
  return result
}
function freezeConfiguration(value: PdfParserConfiguration): PdfParserConfiguration {
  if (value !== null && typeof value === 'object') {
    for (const entry of Object.values(value)) freezeConfiguration(entry)
    Object.freeze(value)
  }
  return value
}

/** Snapshot the callable and its exact administrator-configured identity before any await. */
export function preparePdfParser(parser: TrustedLocalPdfParser | undefined): {
  readonly identity: PdfParserIdentity
  readonly parse: TrustedLocalPdfParser['parse']
  readonly configuration: PdfParserConfiguration
} {
  if (!parser || parser.trust !== 'host-trusted' || parser.mode !== 'local' || typeof parser.parse !== 'function'
    || typeof parser.id !== 'string' || !/^[a-zA-Z0-9._-]{1,128}$/.test(parser.id)
    || typeof parser.version !== 'string' || !/^[a-zA-Z0-9._+-]{1,128}$/.test(parser.version)) fail()
  const encodedConfiguration = canonicalConfiguration(parser.configuration)
  const configuration = freezeConfiguration(JSON.parse(encodedConfiguration) as PdfParserConfiguration)
  const identity = Object.freeze({ id: parser.id, version: parser.version,
    configurationSha256: digest(encodedConfiguration) })
  return Object.freeze({ identity, parse: parser.parse.bind(parser), configuration })
}

export function validatePdfPages(value: unknown, pageCount: unknown, limits: PdfParseLimits): readonly PdfPage[] {
  if (!Number.isSafeInteger(pageCount) || (pageCount as number) < 1 || (pageCount as number) > limits.maxPages
    || !Array.isArray(value) || value.length !== pageCount) fail()
  let bytes = 0
  return Object.freeze(Array.from(value, (entry: unknown, index): PdfPage => {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)
      || Object.keys(entry).length !== 2 || !Object.hasOwn(entry, 'page') || !Object.hasOwn(entry, 'text')) fail()
    const page = entry as PdfPage
    if (page.page !== index + 1 || typeof page.text !== 'string' || page.text.length > limits.maxOutputBytes
      || !page.text.trim() || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(page.text)) fail()
    const data = Buffer.from(page.text, 'utf8')
    bytes += data.length
    if (bytes > limits.maxOutputBytes || data.toString('utf8') !== page.text) fail()
    return Object.freeze({ page: page.page, text: page.text })
  }))
}

export function pdfParsedText(pages: readonly PdfPage[]): string {
  return pages.map(page => `[PDF 第${page.page}页]\n${page.text}`).join('\n\n')
}
export function pdfParsedSha256(pages: readonly PdfPage[]): string { return digest(JSON.stringify(pages)) }

function sameFields(value: unknown, expected: object): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)
    || Object.keys(value).length !== Object.keys(expected).length) return false
  return Object.entries(expected).every(([key, entry]) => Object.hasOwn(value, key)
    && (value as Record<string, unknown>)[key] === entry)
}
function sameBinding(value: unknown, expected: PdfParseBinding): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)
    || Object.keys(value).length !== 4
    || !['source', 'ref', 'rawSha256', 'parser'].every(key => Object.hasOwn(value, key))) return false
  const result = value as Record<string, unknown>
  return result.rawSha256 === expected.rawSha256 && sameFields(result.source, expected.source)
    && sameFields(result.ref, expected.ref) && sameFields(result.parser, expected.parser)
}

export async function parsePdf(
  prepared: ReturnType<typeof preparePdfParser>, binding: PdfParseBinding, data: Uint8Array,
  limits: PdfParseLimits, signal?: AbortSignal,
): Promise<readonly PdfPage[]> {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  let abort!: () => void
  try {
    const interrupted = new Promise<never>((_, reject) => {
      abort = () => {
        controller.abort()
        reject(new Error('停办：附件PDF解析取消或超时'))
      }
      signal?.addEventListener('abort', abort, { once: true })
      timer = setTimeout(abort, limits.timeoutMs)
      if (signal?.aborted) abort()
    })
    if (signal?.aborted) return await interrupted
    // Copy only bounded bytes, isolating persisted raw evidence from parser mutation.
    const request = Object.freeze({ binding, data: Uint8Array.from(data), limits, signal: controller.signal,
      configuration: prepared.configuration })
    const result = await Promise.race([Promise.resolve().then(() => {
      controller.signal.throwIfAborted()
      return prepared.parse(request)
    }), interrupted])
    signal?.throwIfAborted()
    if (!result || !sameBinding(result.binding, binding)) fail()
    const pages = validatePdfPages(result.pages, result.pageCount, limits)
    if (Buffer.byteLength(pdfParsedText(pages)) > limits.maxOutputBytes) fail()
    return pages
  } catch {
    controller.abort()
    throw new Error('停办：附件PDF解析失败、取消、超时或输出无效')
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', abort)
  }
}
