import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { Context } from '@deepseek-ai/cordis'
import { LocalAttachmentStore } from '@deepseek-ai/dsh-attachment-local'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as attachments from '../src/attachments.ts'
import type { AttachmentResolutionOptions } from '../src/attachments.ts'
import type { TrustedLocalPdfParser } from '../src/attachment-parser.ts'

const hash = (data: Uint8Array | string) => createHash('sha256').update(data).digest('hex')
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADElEQVQImWP4z8AAAAMBAQCc479ZAAAAAElFTkSuQmCC', 'base64')

test('真实SDK图片读取原始bytes与ImageBlock，持久重验且不将base64塞入文本prompt', async () => {
  const root = await mkdtemp(join(tmpdir(), 'npc-c02-image-'))
  const ctx = new Context()
  try {
    const service = new LocalAttachmentStore(ctx, { dshHome: root })
    const ref = await service.saveImage({ data: png, mediaType: 'image/png' })
    const message = { id: 'image-message', source: { kind: 'user' }, content: [{ type: 'image', attachment: ref }] }
    const result = await attachments.resolveAttachments(message, {
      sourceSessionId: 'image-session', service, readSourceMessage: async () => message,
    })
    const image = result[0] as any
    assert.equal(image.type, 'image')
    assert.equal(image.version, 1)
    assert.equal(hash(Buffer.from(image.data, 'base64')), image.sha256)
    assert.deepEqual(image.ref, ref)
    assert.deepEqual(attachments.validateAttachmentEvidence(JSON.parse(JSON.stringify(result))), result)
    const reorderedRef = Object.fromEntries(Object.entries(image.ref).reverse())
    assert.deepEqual(attachments.validateAttachmentEvidence([{ ...image, ref: reorderedRef }]), result)
    const helper = (attachments as any).attachmentImageBlocks
    assert.equal(typeof helper, 'function')
    assert.deepEqual(helper(result), [{ type: 'image', attachment: ref }])
    assert.ok(!attachments.attachmentEvidencePrompt(result).includes(image.data))
    assert.equal((attachments as any).attachmentInputModalities(result).includes('image'), true)
    for (const patch of [{ width: ref.width + 1 }, { mediaType: 'image/jpeg' },
      { attachmentId: `sha256:${'0'.repeat(64)}` }]) {
      const forged = { ...message, content: [{ type: 'image', attachment: { ...ref, ...patch } }] }
      await assert.rejects(attachments.resolveAttachments(forged, {
        sourceSessionId: 'image-session', service, readSourceMessage: async () => forged,
      }), /附件/)
    }
    for (const patch of [{ sha256: '0'.repeat(64) }, { data: Buffer.from('forged').toString('base64') },
      { ref: { ...ref, width: ref.width + 1 } }, { ref: { ...ref, mediaType: 'image/jpeg' } },
      { ref: { ...ref, attachmentId: `sha256:${'0'.repeat(64)}` } }, { version: 2 }]) {
      assert.throws(() => attachments.validateAttachmentEvidence([{ ...image, ...patch }]), /附件.*证据/)
    }
  } finally { await ctx.fiber.dispose(); await rm(root, { recursive: true, force: true }) }
})

test('SDK图片返回错误ref/hash/尺寸/媒体类型或超限，不能发布证据', async () => {
  const ref = { attachmentId: `sha256:${hash(png)}`, bytes: png.length, mediaType: 'image/png', width: 1, height: 1 }
  const message = { id: 'im', source: { kind: 'user' }, content: [{ type: 'image', attachment: ref }] }
  for (const variant of ['valid', 'hash', 'ref', 'size', 'media'] as const) {
    const service = { async readImage() { return {
      ref: { ...ref, ...(variant === 'ref' ? { width: 2 } : variant === 'media' ? { mediaType: 'image/jpeg' } : {}) },
      data: variant === 'hash' ? Buffer.alloc(png.length) : variant === 'size' ? png.subarray(1) : png,
    } } }
    const options = { sourceSessionId: 's', readSourceMessage: async () => message, service } as unknown as AttachmentResolutionOptions
    if (variant === 'valid') assert.equal((await attachments.resolveAttachments(message, options))[0].type, 'image')
    else await assert.rejects(attachments.resolveAttachments(message, options), /附件.*完整性/)
  }
  let reads = 0
  const tooLarge = { ...message, content: [{ type: 'image', attachment: { ...ref, width: 100000 } }] }
  await assert.rejects(attachments.resolveAttachments(tooLarge, { sourceSessionId: 's',
    readSourceMessage: async () => tooLarge, service: { async readImage() { reads++; return { ref, data: png } } } as any }), /附件/)
  assert.equal(reads, 0)
})

function pdfFixture() {
  const data = Buffer.from('%PDF-1.7\ntrusted parser fixture\n%%EOF')
  const ref = { attachmentId: `sha256:${hash(data)}`, bytes: data.length, name: 'report.pdf' }
  const message = { id: 'pdf-message', source: { kind: 'user' }, content: [{ type: 'file', attachment: ref }] }
  let calls = 0
  const parser = {
    trust: 'host-trusted', mode: 'local', id: 'test-parser', version: '1.0', configuration: { textOnly: true },
    async parse(request: any) {
      calls++
      assert.deepEqual(request.binding.source, { sessionId: 's', messageId: message.id })
      assert.deepEqual(request.binding.ref, ref)
      assert.equal(request.binding.rawSha256, hash(data))
      assert.equal(hash(request.data), hash(data))
      assert.equal(request.path, undefined)
      assert.equal(request.url, undefined)
      return { binding: request.binding, pageCount: 2, pages: [{ page: 1, text: '第一页' }, { page: 2, text: '第二页' }] }
    },
  }
  const options = { sourceSessionId: 's', readSourceMessage: async () => message,
    service: { async *readFileStream() { yield data } }, pdfParser: parser } as unknown as AttachmentResolutionOptions
  return { data, ref, message, parser, options, calls: () => calls }
}

test('显式本地PDF合同绑定来源/raw hash/解析器，页码与parsed hash持久重验', async () => {
  const f = pdfFixture()
  const result = await attachments.resolveAttachments(f.message, f.options)
  const pdf = result[0] as any
  assert.equal(f.calls(), 1)
  assert.equal(pdf.type, 'pdf')
  assert.equal(pdf.version, 1)
  assert.equal(pdf.rawSha256, hash(f.data))
  assert.notEqual(pdf.parsedSha256, pdf.rawSha256)
  assert.equal(pdf.parser.id, 'test-parser')
  assert.equal(pdf.parser.configurationSha256.length, 64)
  assert.deepEqual(pdf.pages, [{ page: 1, text: '第一页' }, { page: 2, text: '第二页' }])
  assert.match(pdf.text, /第一页/)
  assert.deepEqual(attachments.validateAttachmentEvidence(JSON.parse(JSON.stringify(result))), result)
  for (const patch of [{ rawSha256: pdf.parsedSha256 }, { parsedSha256: pdf.rawSha256 },
    { rawData: Buffer.from('forged').toString('base64') }, { source: { ...pdf.source, messageId: 'other' } },
    { pages: [{ page: 1, text: '伪造' }, pdf.pages[1]] }, { text: '伪造' },
    { parser: { ...pdf.parser, version: '2' } }]) {
    assert.throws(() => attachments.validateAttachmentEvidence([{ ...pdf, ...patch }]), /附件.*证据/)
  }
})

test('PDF默认拒绝，非管理员/非本地/越权合同拒绝，混合批次预检不读取', async () => {
  const f = pdfFixture()
  for (const parser of [undefined, { ...f.parser, trust: 'user' }, { ...f.parser, mode: 'remote' },
    { ...f.parser, version: '' }, { ...f.parser, configuration: { token: undefined } }]) {
    await assert.rejects(attachments.resolveAttachments(f.message, { ...f.options, pdfParser: parser } as any), /附件.*解析/)
  }
  f.options.readSourceMessage = async () => ({ ...f.message, id: 'other' })
  await assert.rejects(attachments.resolveAttachments(f.message, f.options), /权限/)
  assert.equal(f.calls(), 0)
})

test('PDF失败、空扫描页、错误页码/页数/来源绑定及输出超限均停办', async () => {
  for (const variant of ['failure', 'blank', 'page', 'count', 'binding', 'output'] as const) {
    const f = pdfFixture()
    let called = false
    f.parser.parse = async (request: any) => {
      called = true
      if (variant === 'failure') throw new Error('/private/token?credential')
      return { binding: variant === 'binding' ? { ...request.binding, rawSha256: '0'.repeat(64) } : request.binding,
        pageCount: variant === 'count' ? 129 : 1,
        pages: [{ page: variant === 'page' ? 2 : 1, text: variant === 'blank' ? '  ' : variant === 'output' ? 'x'.repeat(256 * 1024 + 1) : '正文' }] }
    }
    await assert.rejects(attachments.resolveAttachments(f.message, f.options), (error: any) => {
      assert.match(error.message, /附件.*解析/)
      assert.ok(!error.message.includes('private') && !error.message.includes('credential'))
      return true
    })
    assert.equal(called, true)
  }
})

test('PDF超时与取消终止等待并通知parser，不导出取消原因或迟到结果', async () => {
  for (const variant of ['timeout', 'cancel'] as const) {
    const f = pdfFixture()
    const controller = new AbortController()
    let parserSignal: AbortSignal | undefined
    let started!: () => void
    const start = new Promise<void>(resolve => { started = resolve })
    f.parser.parse = async request => {
      parserSignal = request.signal
      started()
      return await new Promise(() => {})
    }
    const pending = attachments.resolveAttachments(f.message, { ...f.options, signal: controller.signal,
      pdfLimits: { timeoutMs: 20 } } as any)
    await start
    if (variant === 'cancel') controller.abort(new Error('/private/credential'))
    await assert.rejects(pending, /附件.*解析/)
    assert.equal(parserSignal?.aborted, true)
  }
})

test('PDF管理员配置与函数在授权await前快照，配置hash对应实际传入配置', async () => {
  const f = pdfFixture()
  const configuration = { textOnly: true }
  const parser: TrustedLocalPdfParser = { ...f.parser, trust: 'host-trusted', mode: 'local', configuration,
    async parse(request) {
      assert.deepEqual(request.configuration, { textOnly: true })
      assert.ok(Object.isFrozen(request.configuration))
      assert.equal(request.binding.parser.configurationSha256, hash(JSON.stringify(request.configuration)))
      request.data.fill(0)
      return { binding: request.binding, pageCount: 1, pages: [{ page: 1, text: '快照配置解析' }] }
    } }
  f.options.readSourceMessage = async () => {
    configuration.textOnly = false
    parser.parse = async () => { throw new Error('不能使用迟到替换函数') }
    return f.message
  }
  const result = await attachments.resolveAttachments(f.message, { ...f.options, pdfParser: parser })
  assert.equal((result[0] as any).rawSha256, hash(f.data))
})

test('PDF解析回执binding以精确字段比对，不依赖对象键顺序且拒绝额外字段', async () => {
  for (const extra of [false, true]) {
    const f = pdfFixture()
    f.parser.parse = async request => {
      const binding = { parser: { ...request.binding.parser }, rawSha256: request.binding.rawSha256,
        ref: { name: request.binding.ref.name, bytes: request.binding.ref.bytes, attachmentId: request.binding.ref.attachmentId },
        source: { messageId: request.binding.source.messageId, sessionId: request.binding.source.sessionId },
        ...(extra ? { path: '/private/not-authorized' } : {}) }
      return { binding, pageCount: 1, pages: [{ page: 1, text: '精确回执' }] }
    }
    if (extra) await assert.rejects(attachments.resolveAttachments(f.message, f.options), /解析/)
    else assert.equal((await attachments.resolveAttachments(f.message, f.options))[0].type, 'pdf')
  }
})

test('PDF混合批次无parser或错误原始哈希预检拒绝，parser不得见到伪造bytes', async () => {
  const f = pdfFixture()
  let reads = 0
  const text = Buffer.from('text')
  const textBlock = { type: 'file', attachment: { attachmentId: `sha256:${hash(text)}`, bytes: text.length, name: 'note.txt' } }
  const message = { ...f.message, content: [textBlock, ...f.message.content] }
  await assert.rejects(attachments.resolveAttachments(message, { ...f.options, pdfParser: undefined,
    readSourceMessage: async () => message, service: { async *readFileStream() { reads++; yield text } } }), /解析/)
  assert.equal(reads, 0)
  await assert.rejects(attachments.resolveAttachments(f.message, { ...f.options,
    service: { async *readFileStream() { yield Buffer.alloc(f.data.length) } } }), /完整性/)
  assert.equal(f.calls(), 0)
})

test('图片独立bytes/像素/累计边界及配置硬上限在SDK读取前拒绝', async () => {
  const ref = { attachmentId: `sha256:${hash(png)}`, bytes: png.length, mediaType: 'image/png', width: 1, height: 1 }
  let reads = 0
  const options = { sourceSessionId: 's', service: { async readImage() { reads++; return { ref, data: png } } } }
  for (const patch of [{ bytes: 8 * 1024 * 1024 + 1 }, { width: 8192, height: 8192 },
    { width: -1 }, { mediaType: 'application/pdf' }]) {
    const message = { id: 'im', source: { kind: 'user' }, content: [{ type: 'image', attachment: { ...ref, ...patch } }] }
    await assert.rejects(attachments.resolveAttachments(message, { ...options,
      readSourceMessage: async () => message } as any), /附件/)
  }
  const message = { id: 'im', source: { kind: 'user' }, content: [{ type: 'image', attachment: ref }] }
  for (const imageLimits of [{ maxImageBytes: 1 }, { maxTotalImageBytes: 1 },
    { maxImagePixels: 0 }, { maxImageDimension: 8193 }, { maxImageBytes: Infinity }]) {
    await assert.rejects(attachments.resolveAttachments(message, { ...options, imageLimits,
      readSourceMessage: async () => message } as any), /附件.*容量/)
  }
  assert.equal(reads, 0)
})
