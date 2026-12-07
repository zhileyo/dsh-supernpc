import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Store } from '../src/store.ts'
import { officialRoles, officialRole, preferredExecutionRole, parseRoleFields, savedRoleFields, rolePrompt, rolePromptSource, rolePromptDefaults } from '../src/role-config.ts'
import { adaptRolePrompts } from '../scripts/role-prompt-adaptation.ts'
import { createCourtSession, rosterOf } from '../src/court.ts'

test('12 官原文档案保真，逐条适配默认与浏览器同源，长文保真且非法全文拒绝', () => {
  const browser = readFileSync(new URL('../docs/ui-prototype/role-prompts.js', import.meta.url), 'utf8')
  const data = JSON.parse(browser.slice(browser.indexOf('window.NPCRolePrompts = ') + 'window.NPCRolePrompts = '.length))
  assert.deepEqual(data, { ...rolePromptDefaults, originals: rolePromptSource.roles })
  assert.deepEqual(adaptRolePrompts(rolePromptSource), rolePromptDefaults)
  assert.throws(() => adaptRolePrompts({ ...rolePromptSource, commit: '其他源版本' }), /重新逐条核对/)
  const modified = structuredClone(rolePromptSource)
  modified.roles['中书令'].prompt += '修改'
  modified.roles['中书令'].sha256 = createHash('sha256').update(modified.roles['中书令'].prompt).digest('hex')
  assert.throws(() => adaptRolePrompts(modified), /源角色档案/)
  assert.equal(officialRoles.length, 12)
  for (const config of officialRoles) {
    const record = rolePromptSource.roles[config.id as keyof typeof rolePromptSource.roles]
    const adapted = rolePromptDefaults.roles[config.id as keyof typeof rolePromptDefaults.roles]
    assert.equal(adapted.sourceSha256, record.sha256)
    assert.equal(config.prompt, adapted.prompt)
    assert.notEqual(config.prompt, record.prompt)
    assert.ok(rolePrompt(config).includes(config.prompt!))
  }
  const config = officialRoles[0]!
  const long = '\n  ' + '完整规程\n'.repeat(2000) + '  \n'
  assert.equal(parseRoleFields({ ...config, prompt: long }).prompt, long)
  assert.throws(() => parseRoleFields({ ...config, prompt: '' }), /角色提示词/)
  const unbounded = { ...config, name: '名'.repeat(80), duty: '职'.repeat(200), description: '介'.repeat(2000),
    instructions: '偏'.repeat(8000), prompt: '规'.repeat(100000) }
  assert.deepEqual(parseRoleFields(unbounded), {
    name: unbounded.name, duty: unbounded.duty, description: unbounded.description,
    instructions: unbounded.instructions, prompt: unbounded.prompt, model: null,
  })
})

test('精确旧默认回读升级，其他偏好与版本保留，自定义全文及历史朝议快照不变', () => {
  const currentReview = officialRole('刑部尚书')
  const previousReview = currentReview.prompt!.replace(
    /^2\. 只读检查测试覆盖.*$/m,
    '2. 只读检查测试覆盖，并用本次受控 npc_verify 在验证副本独立复跑已授权检查，记录命令、退出码和关键输出。不得自造 shell、改命令或借既有白名单验证被修改的入口；载体修改须管理员 allowModifiedInputs 合同。需新增测试或修复缺陷发封驳交施工方，不自己写代码。',
  )
  assert.notEqual(previousReview, currentReview.prompt)
  assert.equal(savedRoleFields('刑部尚书', { ...currentReview, prompt: previousReview }).prompt, currentReview.prompt)
  assert.equal(savedRoleFields('刑部尚书', { ...currentReview, prompt: previousReview + '\n自定补充' }).prompt, previousReview + '\n自定补充')
  const dir = mkdtempSync(join(tmpdir(), 'npc-role-upgrade-'))
  let store = new Store(dir)
  try {
    const original = rolePromptSource.roles['中书令'].prompt
    const fields = { ...officialRole('中书令'), prompt: original, name: '承旨官',
      instructions: '保留我的偏好', model: { provider: 'p', model: 'm' } }
    const court = store.courtRead()
    const historical = createCourtSession(court, { title: '旧版朝议', sessionId: 's1', officials: ['zhongshu', 'menxia'] })
    historical.roster = [{ ...rosterOf('zhongshu')!, config: { ...fields, revision: 7, customized: true } },
      rosterOf('menxia')!]
    store.courtWrite(court)
    // 直接植入上一版已保存数据，避免用本版保存流程作为迁移前置。
    store.close()
    const db = new DatabaseSync(join(dir, 'state.sqlite'))
    try {
      db.prepare('INSERT INTO role_config VALUES(?,?,?,?)').run('s1', '中书令', 7, JSON.stringify(fields))
      db.prepare('INSERT INTO role_config VALUES(?,?,?,?)').run('s2', '中书令', 4, JSON.stringify({ ...fields, prompt: original + '自定补充' }))
    } finally { db.close() }
    store = new Store(dir)
    const upgraded = store.roleRead('s1', '中书令')
    assert.equal(upgraded.prompt, officialRole('中书令').prompt)
    assert.equal(upgraded.revision, 7)
    assert.equal(upgraded.name, fields.name)
    assert.equal(upgraded.instructions, fields.instructions)
    assert.deepEqual(upgraded.model, fields.model)
    assert.equal(upgraded.customized, true)
    assert.equal(store.roleRead('s2', '中书令').prompt, original + '自定补充')
    assert.deepEqual(store.courtRead(), court)
    assert.equal(store.courtRead().sessions[0]!.roster![0]!.config!.prompt, original)
    store.close()
    store = new Store(dir)
    assert.equal(store.roleRead('s1', '中书令').revision, 7)
    assert.equal(store.roleWrite('s1', '中书令', null, 7).prompt, officialRole('中书令').prompt)
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }) }
})
test('点名偏好只作用于适合阶段，不替换独立质量门身份', () => {
  assert.equal(preferredExecutionRole('plan', '尚书令'), '尚书令')
  assert.equal(preferredExecutionRole('work', '户部'), '户部尚书')
  assert.equal(preferredExecutionRole('work', '刑部尚书'), '工部尚书')
  assert.equal(preferredExecutionRole('plan', '礼部尚书'), '中书令')
  assert.equal(preferredExecutionRole('answer', '礼部尚书'), '礼部尚书')
  assert.equal(preferredExecutionRole('answer', '未知官'), '中书令')
  for (const role of officialRoles) {
    assert.equal(preferredExecutionRole('review', role.id), '刑部尚书')
    assert.equal(preferredExecutionRole('gate', role.id), '门下侍中')
    assert.equal(preferredExecutionRole('audit', role.id), '御史台')
    assert.equal(preferredExecutionRole('knowledge', role.id), '太史令')
    assert.equal(preferredExecutionRole('research', role.id), '翰林学士')
  }
})

test('角色默认官方配置，覆盖按会话保存、版本冲突拒绝，恢复默认且重启仍有版本', () => {
  const dir = mkdtempSync(join(tmpdir(), 'npc-role-'))
  let store = new Store(dir)
  try {
    const official = store.roleRead('s1', '中书令')
    assert.equal(official.customized, false)
    assert.equal(official.model, null)
    assert.ok(official.description)
    const custom = store.roleWrite('s1', '中书令', {
      name: '承旨官', duty: '统筹', description: '核对原旨', instructions: '先核对证据',
      model: { provider: 'p', model: 'm' },
    }, official.revision)
    assert.equal(custom.customized, true)
    assert.equal(custom.name, '承旨官')
    assert.equal(custom.prompt, official.prompt, '旧字段保存自动补全文且保留原偏好')
    const long = '\n  自定规程\n' + '逐条办事\n'.repeat(20000) + '\n  尾部\n'
    const instructions = '先核对证据\n'.repeat(1000)
    const edited = store.roleWrite('s1', '中书令', { ...custom, prompt: long, instructions }, custom.revision)
    store.close()
    store = new Store(dir)
    assert.equal(store.roleRead('s1', '中书令').prompt, long)
    assert.equal(store.roleRead('s1', '中书令').instructions, instructions.trim())
    assert.equal(store.roleRead('s2', '中书令').customized, false)
    assert.throws(() => store.roleWrite('s1', '中书令', null, official.revision), /版本冲突/)
    assert.throws(() => store.roleWrite('s1', '中书令', { ...custom, name: '' }, custom.revision), /名称/)
    assert.throws(() => store.roleRead('s1', '不存在'), /角色/)
    const reset = store.roleWrite('s1', '中书令', null, edited.revision)
    assert.equal(reset.name, '中书令')
    assert.equal(reset.customized, false)
    assert.equal(reset.prompt, official.prompt)
    store.close()
    store = new Store(dir)
    assert.equal(store.roleRead('s1', '中书令').revision, reset.revision)
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }) }
})
