import { test } from 'node:test'
import assert from 'node:assert/strict'
import { officialRoles } from '../src/role-config.ts'

test('全部百官完整名称可通过提及与下旨解析', () => {
  for (const role of officialRoles) {
    assert.deepEqual(parseIntake(`@${role.id} 核对原旨`), { text: '核对原旨', preferredRole: role.id })
    assert.deepEqual(parseIntake(`/npc ${role.id} 核对原旨`), { text: '核对原旨', preferredRole: role.id })
  }
})
import { parseIntake, consumeMentions } from '../src/intake.ts'
import type { AttachmentEvidence } from '../src/attachments.ts'

test('品级仅在下旨解析，默认自动，显式值保留原旨且非法值拒绝', () => {
  assert.deepEqual(parseIntake('/npc --grade M 修改按钮'), { text: '修改按钮', requestedGrade: 'M' })
  assert.deepEqual(parseIntake('@工部 --grade S1 修改按钮'), { text: '修改按钮', preferredRole: '工部', requestedGrade: 'S1' })
  assert.deepEqual(parseIntake('/npc --grade XL --plan {"text":"原旨","plan":{"steps":[]}}'),
    { text: '原旨', plan: { steps: [] }, requestedGrade: 'XL' })
  assert.deepEqual(parseIntake('/npc --plan {"text":"原旨","plan":{"steps":[]},"requestedGrade":"M"}'),
    { text: '原旨', plan: { steps: [] }, requestedGrade: 'M' })
  assert.throws(() => parseIntake('/npc --grade M --plan {"text":"原旨","plan":{"steps":[]},"requestedGrade":"L"}'), /不一致/)
  for (const flag of ['--grade low 修改按钮', '--grade M', '--grade']) assert.throws(() => parseIntake(`/npc ${flag}`))
})

test('命令与角色提及统一解析，普通消息不建单', () => {
  assert.deepEqual(parseIntake('/npc 工部 修改按钮'), { text: '修改按钮', preferredRole: '工部' })
  assert.deepEqual(parseIntake('@中书令 检查需求'), { text: '检查需求', preferredRole: '中书令' })
  assert.deepEqual(parseIntake('@npc 回答问题'), { text: '回答问题' })
  assert.equal(parseIntake('普通讨论 @npc'), undefined)
  assert.throws(() => parseIntake('/npc   '), /旨意/)
})

test('消费提及只移除已持久受理消息，保留同批普通消息', async () => {
  const messages = [
    { id: 'm1', content: [{ type: 'text', text: '@npc 修复' }], source: { kind: 'user' } },
    { id: 'm2', content: [{ type: 'text', text: '普通问题' }], source: { kind: 'user' } },
  ]
  const accepted: string[] = []
  const retained = await consumeMentions(messages, async (m) => { accepted.push(m.id) })
  assert.deepEqual(accepted, ['m1'])
  assert.deepEqual(retained.map(m => m.id), ['m2'])
  await assert.rejects(consumeMentions(messages, async () => { throw new Error('存储失败') }))
})

test('附件经宿主resolver受理，原旨和轻量计划不被正文替换', async () => {
  const message = { id: 'attached', source: { kind: 'user' }, content: [
    { type: 'text', text: '@npc --plan {"text":"原旨","plan":{"steps":[]}}' },
    { type: 'file', attachment: { attachmentId: 'sha256:test', name: 'a.txt', bytes: 1 } },
  ] }
  const evidence = Object.freeze([{ type: 'file' as const, ref: Object.freeze({
    attachmentId: 'sha256:test' as AttachmentEvidence['ref']['attachmentId'], bytes: 1 }),
    sha256: 'test', encoding: 'utf-8' as const, text: '附件正文' }])
  let resolved = false
  const retained = await consumeMentions([message], async (m, parsed) => {
    assert.equal(m, message)
    assert.equal(resolved, true)
    assert.equal(parsed.text, '原旨')
    assert.deepEqual(parsed.plan, { steps: [] })
    assert.deepEqual(parsed.attachments, evidence)
  }, async m => { assert.equal(m, message); resolved = true; return evidence })
  assert.deepEqual(retained, [])
})

test('附件无resolver、解析失败或空取证均安全拒绝，不受理', async () => {
  const message = { id: 'attached', source: { kind: 'user' }, content: [
    { type: 'text', text: '@npc 原旨' }, { type: 'file' },
  ] }
  let accepts = 0
  const accept = async () => { accepts++ }
  await assert.rejects(consumeMentions([message], accept), /附件.*能力/)
  await assert.rejects(consumeMentions([message], accept, async () => { throw new Error('停办') }), /停办/)
  await assert.rejects(consumeMentions([message], accept, async () => []), /附件.*证据/)
  await assert.rejects(consumeMentions([{ ...message, content: [...message.content, { type: 'file' }] }], accept,
    async () => [{ type: 'file', ref: { attachmentId: 'sha256:test' as AttachmentEvidence['ref']['attachmentId'],
      bytes: 1 }, sha256: 'test', encoding: 'utf-8', text: 'partial' }]), /附件.*证据/)
  assert.equal(accepts, 0)
})

test('普通附件消息和模型消息不触发resolver', async () => {
  const messages = [
    { id: 'ordinary', source: { kind: 'user' }, content: [{ type: 'file' }] },
    { id: 'model', source: { kind: 'model' }, content: [{ type: 'text', text: '@npc 原旨' }, { type: 'file' }] },
  ]
  assert.deepEqual(await consumeMentions(messages, async () => { assert.fail() }, async () => { assert.fail() }), messages)
})
