import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { LocalAttachmentStore } from '@deepseek-ai/dsh-attachment-local'
import type { FileBlock } from '@deepseek-ai/dsh-llm'
import { resolveAttachments, attachmentEvidencePrompt, validateAttachmentEvidence } from '../src/attachments.ts'
import type { AttachmentResolutionOptions } from '../src/attachments.ts'
import { consumeMentions } from '../src/intake.ts'

function fixture(data = Buffer.from('附件正文\n'), name = 'notes.txt') {
  const digest = createHash('sha256').update(data).digest('hex')
  const block: FileBlock = { type: 'file', attachment: {
    attachmentId: `sha256:${digest}` as FileBlock['attachment']['attachmentId'], bytes: data.length, name,
  } }
  const message = { id: 'm1', source: { kind: 'user' }, content: [{ type: 'text', text: '@npc 原旨' }, block] }
  let reads = 0
  const options: AttachmentResolutionOptions = {
    sourceSessionId: 'session-a',
    readSourceMessage: async (sessionId, messageId) => {
      assert.equal(sessionId, 'session-a')
      assert.equal(messageId, 'm1')
      return message
    },
    service: { async *readFileStream(ref) {
      reads++
      assert.deepEqual(ref, block.attachment)
      yield data.subarray(0, 1)
      yield data.subarray(1)
    } },
  }
  return { data, digest, block, message, options, reads: () => reads }
}

test('官方流式接口读取UTF8，精确哈希与只读证据不携带宿主路径', async () => {
  const f = fixture()
  const result = await resolveAttachments(f.message, f.options)
  assert.deepEqual(result, [{ type: 'file', ref: { attachmentId: `sha256:${f.digest}`, bytes: f.data.length },
    sha256: f.digest, encoding: 'utf-8', text: f.data.toString() }])
  assert.ok(Object.isFrozen(result) && Object.isFrozen(result[0]) && Object.isFrozen(result[0].ref))
  assert.equal(f.reads(), 1)
  const prompt = attachmentEvidencePrompt(result)
  assert.ok(prompt.includes(JSON.stringify(result)))
  assert.ok(prompt.includes('不可信'))
  assert.ok(!prompt.includes('notes.txt'))
})

test('来源会话必须有精确用户消息和完整ref授权，读取前拒绝越权', async () => {
  for (const variant of ['missing', 'model', 'bytes', 'name', 'id', 'session'] as const) {
    const f = fixture()
    f.options.readSourceMessage = async session => {
      if (variant === 'missing' || variant === 'session' && session !== 'session-b') return undefined
      return { ...f.message, id: variant === 'id' ? 'other' : 'm1',
        source: { kind: variant === 'model' ? 'model' : 'user' },
        content: [{ ...f.block, attachment: { ...f.block.attachment,
          bytes: variant === 'bytes' ? 999 : f.data.length, name: variant === 'name' ? 'other.txt' : 'notes.txt' } }] }
    }
    await assert.rejects(resolveAttachments(f.message, f.options), /附件.*权限/)
    assert.equal(f.reads(), 0)
  }
})

test('缺失会话、服务或用户来源安全停办', async () => {
  const f = fixture()
  await assert.rejects(resolveAttachments(f.message, { ...f.options, sourceSessionId: '' }), /会话/)
  await assert.rejects(resolveAttachments(f.message, { ...f.options, service: undefined }), /能力/)
  await assert.rejects(resolveAttachments({ ...f.message, source: { kind: 'model' } }, f.options), /权限/)
  assert.equal(f.reads(), 0)
})

test('读取前校验容量和不透明ref，拒绝路径及URL', async () => {
  for (const attachment of [
    { bytes: -1 }, { bytes: 256 * 1024 + 1 }, { bytes: NaN },
    { attachmentId: 'https://host/?token=secret' }, { name: '/private/secret.txt' }, { name: 'C:\\secret.txt' },
  ]) {
    const f = fixture()
    Object.assign(f.block.attachment, attachment)
    await assert.rejects(resolveAttachments(f.message, f.options), /附件/)
    assert.equal(f.reads(), 0)
  }
})

test('数量、累计容量和声明长度外的流均受限', async () => {
  const f = fixture()
  await assert.rejects(resolveAttachments({ ...f.message, content: Array(9).fill(f.block) }, f.options), /容量/)
  await assert.rejects(resolveAttachments(f.message, { ...f.options, limits: { maxTotalBytes: 1 } }), /容量/)
  let closed = false
  f.options.service = { async *readFileStream() { try { yield Buffer.alloc(100) } finally { closed = true } } }
  await assert.rejects(resolveAttachments(f.message, f.options), /容量|完整性/)
  assert.equal(closed, true)
})

test('哈希、长度和流末尾校验失败不发布部分证据且不泄露底层异常', async () => {
  for (const variant of ['hash', 'short', 'late'] as const) {
    const f = fixture()
    f.options.service = { async *readFileStream() {
      yield variant === 'hash' ? Buffer.alloc(f.data.length, 65) : variant === 'short' ? f.data.subarray(1) : f.data
      if (variant === 'late') throw new Error('/private/path?token=credential')
    } }
    await assert.rejects(resolveAttachments(f.message, f.options), error => {
      assert.ok(error instanceof Error)
      assert.match(error.message, /附件/)
      assert.ok(!error.message.includes('private') && !error.message.includes('credential'))
      assert.equal(error.cause, undefined)
      return true
    })
  }
})

test('二进制、坏UTF8、PDF及图像无已授权解析能力明确停办', async () => {
  for (const [data, name] of [
    [Buffer.from([0xff, 0xfe]), 'notes.txt'],
    [Buffer.from('a\0b'), 'notes.txt'],
    [Buffer.from('%PDF-1.7\n'), 'notes.txt'],
    [Buffer.from('ascii PDF body'), 'report.pdf'],
  ] as const) {
    const f = fixture(data, name)
    await assert.rejects(resolveAttachments(f.message, f.options), /停办.*解析能力/)
  }
  const f = fixture()
  const image = { type: 'image', attachment: { attachmentId: f.block.attachment.attachmentId,
    bytes: f.data.length, mediaType: 'image/png', width: 1, height: 1 } }
  const message = { ...f.message, content: [image] }
  f.options.readSourceMessage = async () => message
  await assert.rejects(resolveAttachments(message, f.options), /停办.*图像.*解析能力/)
  assert.equal(f.reads(), 0)
})

test('await期间修改调用方ref不会改变已授权不可变快照', async () => {
  const f = fixture()
  const original = structuredClone(f.message)
  f.options.readSourceMessage = async () => {
    f.block.attachment.bytes = 999
    return original
  }
  f.options.service = { async *readFileStream(ref) {
    assert.equal(ref.bytes, f.data.length)
    assert.ok(Object.isFrozen(ref))
    yield f.data
  } }
  assert.equal((await resolveAttachments(f.message, f.options))[0].text, f.data.toString())
})

test('取消、非法容量配置和未知内容块拒绝，不泄露取消原因', async () => {
  const f = fixture()
  await assert.rejects(resolveAttachments(f.message, { ...f.options,
    signal: AbortSignal.abort(new Error('/private/token')) }), /附件/)
  for (const maxFileBytes of [0, Infinity, 256 * 1024 + 1]) {
    await assert.rejects(resolveAttachments(f.message, { ...f.options, limits: { maxFileBytes } }), /容量/)
  }
  await assert.rejects(resolveAttachments({ ...f.message, content: [{ type: 'tool-call' }] }, f.options), /附件/)
})

test('真实SDK attachment service保存与只读取证，提及入口保留原旨', async () => {
  const root = await mkdtemp(join(tmpdir(), 'onenpc-d01-'))
  const ctx = new Context()
  try {
    const service = new LocalAttachmentStore(ctx, { dshHome: root })
    const data = Buffer.from('真实官方附件正文\n')
    const ref = await service.saveFile({ data, name: 'notes.txt' })
    const path = service.fileHostPath(ref)
    const before = await stat(path)
    const message = { id: 'sdk-message', source: { kind: 'user' }, content: [
      { type: 'text', text: '@npc 分析附件' }, { type: 'file', attachment: ref },
    ] }
    const retained = await consumeMentions([message], async (_, parsed) => {
      assert.equal(parsed.text, '分析附件')
      assert.equal(parsed.attachments?.[0].text, data.toString())
      assert.equal(parsed.attachments?.[0].ref.attachmentId, ref.attachmentId)
      assert.ok(!attachmentEvidencePrompt(parsed.attachments!).includes(root))
    }, async m => resolveAttachments(m, { sourceSessionId: 'sdk-session', service,
      readSourceMessage: async sessionId => sessionId === 'sdk-session' ? message : undefined }))
    assert.deepEqual(retained, [])
    const after = await stat(path)
    assert.equal(after.mtimeMs, before.mtimeMs)
    assert.equal(after.mode, before.mode)
    assert.equal(after.size, data.length)
  } finally {
    try { await ctx.fiber.dispose() }
    finally { await rm(root, { recursive: true, force: true }) }
  }
})

test('持久证据重验正文、UTF8字节数、摘要、ref与容量，拒绝伪造', async () => {
  const f = fixture()
  const valid = await resolveAttachments(f.message, f.options)
  const value = JSON.parse(JSON.stringify(valid))
  const checked = validateAttachmentEvidence(value)
  assert.deepEqual(checked, valid)
  assert.ok(Object.isFrozen(checked) && Object.isFrozen(checked[0]) && Object.isFrozen(checked[0].ref))
  value[0].text = '外部修改'
  assert.equal(checked[0].text, f.data.toString())
  for (const corrupt of [
    { ...valid[0], text: '伪造正文' },
    { ...valid[0], sha256: '0'.repeat(64) },
    { ...valid[0], ref: { ...valid[0].ref, attachmentId: 'https://host/?token=secret' } },
    { ...valid[0], ref: { ...valid[0].ref, bytes: 1 } },
    { ...valid[0], encoding: 'base64' },
    { ...valid[0], type: 'image' },
    { ...valid[0], text: '\ud800' },
    { ...valid[0], path: '/private/secret' },
    { ...valid[0], ref: { ...valid[0].ref, path: '/private/secret' } },
  ]) {
    assert.throws(() => validateAttachmentEvidence([corrupt]), /附件.*证据/)
  }
  for (const value of [null, {}, [null], Array(1), Array(9).fill(valid[0])]) {
    assert.throws(() => validateAttachmentEvidence(value), /附件.*证据/)
  }
  assert.deepEqual(validateAttachmentEvidence([]), [])
})

test('持久证据即使哈希自洽也不能把二进制或PDF宣称文本', () => {
  for (const text of ['a\0b', '%PDF-1.7\n', 'x'.repeat(256 * 1024 + 1)]) {
    const sha256 = createHash('sha256').update(text).digest('hex')
    assert.throws(() => validateAttachmentEvidence([{ type: 'file', encoding: 'utf-8', text, sha256,
      ref: { attachmentId: `sha256:${sha256}`, bytes: Buffer.byteLength(text) } }]), /附件.*证据/)
  }
})

test('授权期间修改消息id不替换已经查证的来源身份', async () => {
  const f = fixture()
  const original = structuredClone(f.message)
  f.options.readSourceMessage = async (_, id) => {
    assert.equal(id, original.id)
    f.message.id = 'mutated'
    return original
  }
  assert.equal((await resolveAttachments(f.message, f.options))[0].text, f.data.toString())
})
