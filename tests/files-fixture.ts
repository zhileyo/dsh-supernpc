import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { workspaceBaseline, createTaskWorkspace } from '../src/workspace.ts'
import type { TaskWorkspace } from '../src/workspace.ts'

export function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'npc-files-')))
  const source = join(root, 'source')
  mkdirSync(source)
  writeFileSync(join(source, 'a.txt'), 'original')
  return { root, source, leases: join(root, 'leases') }
}
export async function fileWorkspace(f: ReturnType<typeof fixture>, taskId = 't'): Promise<TaskWorkspace> {
  assert.equal(typeof workspaceBaseline, 'function')
  return createTaskWorkspace({ source: f.source, cwd: join(f.root, 'work', 'repo'), taskId,
    token: 'token', ...await workspaceBaseline(f.source), state: 'reserved' })
}
