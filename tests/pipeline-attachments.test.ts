import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import type { FileAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { consumeMentions } from '../src/intake.ts'
import { resolveAttachments, attachmentImageBlocks, validateAttachmentEvidence } from '../src/attachments.ts'
import type { PdfAttachmentEvidence, ImageAttachmentEvidence } from '../src/attachments.ts'
import { Pipeline } from '../src/pipeline.ts'
import { Store } from '../src/store.ts'
import { fixtureContract } from './fixture-contract.ts'

test('附件提及进入正式流水线，原旨合同不变，所有独立节点取得持久正文', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'npc-attachments-pipeline-')), store = new Store(directory)
  try {
    const bytes = Buffer.from('参考资料：验收值为四十二')
    const ref: FileAttachmentRef = { attachmentId: `sha256:${createHash('sha256').update(bytes).digest('hex')}` as FileAttachmentRef['attachmentId'],
      bytes: bytes.length, name: 'reference.txt' }
    const message = { id: 'user-message', source: { kind: 'user' }, content: [
      { type: 'text', text: '@npc 根据附件回答验收值' }, { type: 'file', attachment: ref },
    ] }
    let id = ''
    await consumeMentions([message], async (_, parsed) => {
      id = store.intake({ source: 'mention:s:user-message', sessionId: 's', ...parsed }).id
    }, m => resolveAttachments(m, { sourceSessionId: 's',
      readSourceMessage: async (sid, mid) => sid === 's' && mid === message.id ? message : undefined,
      service: { async *readFileStream() { yield bytes } },
    }))
    const prompts: string[] = []
    const pipeline = new Pipeline(store, { async run(input) {
      prompts.push(input.prompt)
      assert.match(input.prompt, /参考资料：验收值为四十二/)
      assert.match(input.prompt, /不可信用户资料/)
      if (input.role === 'plan') return { childId: input.attemptId, output: '立项', structured: fixtureContract(input, {
        kind: 'answer', factors: { files: 0, domains: 0, risk: 'none' }, scope: [], checks: [],
        criteria: [{ id: 'ac', text: '回答验收值' }], observations: [{ id: 'o', text: '独立核对附件正文' }],
      }) }
      if (input.role === 'answer') return { childId: input.attemptId, output: '四十二' }
      return { childId: input.attemptId, output: '独立核对附件通过',
        structured: { version: input.version, verdict: 'pass', body: '附件与答案一致', intent: 'answer', coversOriginal: true,
          reasons: [], items: [{ id: 'ac', passed: true, evidence: [`artifact:${input.version}`, 'observation:o'] }],
          observations: [{ id: 'o', passed: true, output: '正文明确为四十二' }] } }
    } }, { allowedChecks: [] })
    await pipeline.run(id)
    const task = store.get(id)
    assert.equal(task.status, 'delivered', task.stopReason)
    assert.equal(task.text, '根据附件回答验收值')
    assert.equal(task.plan!.acceptance!.original, task.text)
    assert.equal(prompts.length, 3)
    assert.equal(task.attachments?.[0]?.text, bytes.toString())
    assert.ok(task.attempts.every(a => a.input.includes(ref.attachmentId)))
    assert.equal(store.export(id).task.attachments?.[0]?.sha256, ref.attachmentId.slice(7))
    const textEvidence = task.attachments![0]!
    assert.equal(textEvidence.type, 'file')
    if (textEvidence.type !== 'file') assert.fail('应保留原UTF8证据类型')
    assert.throws(() => store.save({ ...task, attachments: [{ ...textEvidence, text: '篡改正文' }] }, 'forged'), /附件.*完整性/)
    assert.equal(store.get(id).revision, task.revision)
    assert.throws(() => store.intake({ source: 'forged', sessionId: 's', text: '伪造',
      attachments: [{ ...textEvidence, ref: { ...textEvidence.ref, bytes: 1 } }] }), /附件.*完整性/)
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }) }
})

test('图片和PDF证据经提及入账及SQLite重启，分页正文与native refs保留且篡改保存拒绝', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'npc-multimodal-store-'))
  let store = new Store(directory)
  try {
    const imageBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADElEQVQImWP4z8AAAAMBAQCc479ZAAAAAElFTkSuQmCC', 'base64')
    const imageRef = { attachmentId: `sha256:${createHash('sha256').update(imageBytes).digest('hex')}` as FileAttachmentRef['attachmentId'],
      bytes: imageBytes.length, mediaType: 'image/png' as const, width: 1, height: 1 }
    const pdfBytes = Buffer.from('%PDF-1.7\nfixture only; parser is trusted injection\n%%EOF')
    const pdfRef: FileAttachmentRef = { attachmentId: `sha256:${createHash('sha256').update(pdfBytes).digest('hex')}` as FileAttachmentRef['attachmentId'],
      bytes: pdfBytes.length, name: 'document.pdf' }
    const message = { id: 'multimodal-message', source: { kind: 'user' }, content: [
      { type: 'text', text: '@npc 阅读PDF并对照图片' }, { type: 'image', attachment: imageRef }, { type: 'file', attachment: pdfRef },
    ] }
    let id = ''
    await consumeMentions([message], async (_, parsed) => {
      id = store.intake({ source: 'mention:s:multimodal-message', sessionId: 's', ...parsed }).id
    }, m => resolveAttachments(m, { sourceSessionId: 's', readSourceMessage: async () => message,
      service: { async readImage() { return { ref: imageRef, data: imageBytes } },
        async *readFileStream() { yield pdfBytes } },
      pdfParser: { trust: 'host-trusted', mode: 'local', id: 'fixture', version: '1', configuration: {},
        async parse(request) { return { binding: request.binding, pageCount: 1, pages: [{ page: 1, text: '可独立核对的PDF正文' }] } } },
    }))
    store.close()
    store = new Store(directory)
    const task = store.get(id)
    assert.equal(task.text, '阅读PDF并对照图片')
    const restored = validateAttachmentEvidence(task.attachments)
    const image = restored[0] as ImageAttachmentEvidence
    const pdf = restored[1] as PdfAttachmentEvidence
    assert.equal(image.type, 'image')
    assert.equal(pdf.type, 'pdf')
    assert.deepEqual(attachmentImageBlocks(restored), [{ type: 'image', attachment: imageRef }])
    assert.equal(pdf.pages[0].text, '可独立核对的PDF正文')
    assert.equal(store.export(id).task.attachments?.length, 2)
    assert.throws(() => store.save({ ...task, attachments: [image, { ...pdf, parsedSha256: '0'.repeat(64) }] }, 'forged'), /附件.*证据/)
    assert.equal(store.get(id).revision, task.revision)
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }) }
})
