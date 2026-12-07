import { createHash } from 'node:crypto'
import { constants, lstatSync, realpathSync, openSync, fstatSync, readSync, closeSync } from 'node:fs'
import type { Stats } from 'node:fs'
import { resolve, join, posix, win32 } from 'node:path'
import type { Artifact, Check, CheckSpec } from './domain.ts'
import type { AllowedCheck } from './evidence.ts'

/**
 * Administrator-only completeness promise, NOT a sandbox read allowlist.
 * The current validators can read the whole verification copy. The host must trust
 * their implementation to depend only on these exact files (including absence/mode),
 * not directory enumeration, Git metadata, time, randomness or undeclared files.
 * inputs must include workspace validator entry points, configs and transitive imports.
 * environmentHash pins the validator/runtime and ALL external inputs/readPaths.
 * Change that digest whenever any such dependency changes. Never take this from a model.
 */
export interface CheckDependencyContract {
  version: 1
  trust: 'host-trusted'
  inputs: string[]
  environmentHash: string
}
export interface DependencyInput { path: string; hash: string | null; mode: number | null }
export interface CheckInputs { artifactHash: string; contractHash: string; files: DependencyInput[] }
/** Optional persisted Check fields; separate until the domain owner adopts them. */
export interface CheckReuseFields {
  dependencyHash?: string
  currentInputs?: CheckInputs
  reusedFrom?: string
  sourceVersion?: string
}
export type ReusableCheck = Check & CheckReuseFields
export interface CheckDependencyReceipt { dependencyHash: string; currentInputs: CheckInputs }

const digest = (value: unknown): string => {
  const canonical = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(canonical)
    if (item && typeof item === 'object') return Object.fromEntries(Object.entries(item)
      .filter(([, v]) => v !== undefined).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, canonical(v)]))
    return item
  }
  return createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex')
}
const sha256 = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const sameSpec = (a: CheckSpec, b: CheckSpec) => a.id === b.id && a.command === b.command
  && JSON.stringify(a.args) === JSON.stringify(b.args)
const execution = (check: Check) => check.purpose === undefined || check.purpose === 'execution'

export function validateDependencyContract(allowed: AllowedCheck): CheckDependencyContract | undefined {
  const contract = allowed.dependencies
  if (contract === undefined) return undefined
  if (!contract || contract.version !== 1 || contract.trust !== 'host-trusted' || !sha256(contract.environmentHash)
    || !Array.isArray(contract.inputs) || !contract.inputs.length || contract.inputs.length > 1000) {
    throw new Error('检查依赖须为管理员固定的 host-trusted v1 合同，包含非空精确文件集与环境摘要')
  }
  for (const path of contract.inputs) {
    if (typeof path !== 'string' || !path || posix.isAbsolute(path) || win32.isAbsolute(path)
      || posix.normalize(path) !== path || path.endsWith('/') || /[\\\0:*?[\]{}]/.test(path)
      || path.split('/').some(part => part === '.' || part === '..' || part.toLowerCase() === '.git')) {
      throw new Error('检查依赖路径须为规范仓库相对文件路径，禁止越界、Git 元数据及通配符')
    }
  }
  if (new Set(contract.inputs).size !== contract.inputs.length) throw new Error('检查依赖路径重复')
  return { version: 1, trust: 'host-trusted', inputs: [...contract.inputs].sort(), environmentHash: contract.environmentHash }
}
function authorization(spec: CheckSpec, allowed: readonly AllowedCheck[]): AllowedCheck | undefined {
  const matches = allowed.filter(a => a.command === spec.command && JSON.stringify(a.args) === JSON.stringify(spec.args))
  if (matches.length > 1 && matches.some(a => a.dependencies !== undefined)) throw new Error('检查依赖授权重复，无法确定固定合同')
  return matches[0]
}
function contractHash(allowed: AllowedCheck): string | undefined {
  const contract = validateDependencyContract(allowed)
  if (!contract) return undefined
  return digest({ contract, command: allowed.command, args: allowed.args, allowModifiedInputs: allowed.allowModifiedInputs === true,
    readPaths: [...allowed.readPaths ?? []].sort(), container: allowed.container ?? null })
}
function stable(a: Stats, b: Stats) {
  return a.dev === b.dev && a.ino === b.ino && a.mode === b.mode && a.nlink === b.nlink && a.size === b.size
    && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs
}
const changed = () => new Error('检查依赖路径、身份或正文变化，禁止复用')
function fileInput(cwd: string, path: string): DependencyInput {
  const parents: { path: string; stat: Stats }[] = []
  let parent = cwd
  for (const part of ['', ...path.split('/').slice(0, -1)]) {
    if (part) parent = join(parent, part)
    let stat: Stats
    try { stat = lstatSync(parent) }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
      for (const node of parents) if (!stable(node.stat, lstatSync(node.path))) throw changed()
      return { path, hash: null, mode: null }
    }
    if (!stat.isDirectory() || stat.isSymbolicLink() || realpathSync(parent) !== parent) throw changed()
    parents.push({ path: parent, stat })
  }
  const full = resolve(cwd, path)
  let before: Stats
  try { before = lstatSync(full) }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
    for (const node of parents) if (!stable(node.stat, lstatSync(node.path))) throw changed()
    return { path, hash: null, mode: null }
  }
  if (!before.isFile() || before.nlink !== 1 || before.isSymbolicLink()) throw new Error('检查依赖只接收普通单链接文件')
  if (before.size > 256_000_000) throw new Error('检查依赖文件超过容量边界')
  const fd = openSync(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const opened = fstatSync(fd)
    if (!opened.isFile() || opened.nlink !== 1 || !stable(before, opened)) throw changed()
    const hash = createHash('sha256'), buffer = Buffer.alloc(64 * 1024)
    let offset = 0
    while (offset < opened.size) {
      const length = readSync(fd, buffer, 0, Math.min(buffer.length, opened.size - offset), offset)
      if (!length) throw changed()
      hash.update(buffer.subarray(0, length))
      offset += length
    }
    if (readSync(fd, buffer, 0, 1, offset) || !stable(opened, fstatSync(fd)) || !stable(opened, lstatSync(full))) throw changed()
    for (const node of parents) if (!stable(node.stat, lstatSync(node.path)) || realpathSync(node.path) !== node.path) throw changed()
    return { path, hash: hash.digest('hex'), mode: opened.mode & 0o777 }
  } finally { closeSync(fd) }
}
export async function checkDependencyReceipt(cwd: string, spec: CheckSpec, allowed: readonly AllowedCheck[],
  artifactHash: string): Promise<CheckDependencyReceipt | undefined> {
  const fixed = authorization(spec, allowed)
  if (!fixed) return undefined
  const contract = validateDependencyContract(fixed)
  if (!contract) return undefined
  if (realpathSync(cwd) !== cwd) throw changed()
  const files = contract.inputs.map(path => fileInput(cwd, path))
  const hash = contractHash(fixed)!
  return { dependencyHash: digest({ contractHash: hash, files }), currentInputs: { artifactHash, contractHash: hash, files } }
}
/** Content-addressed reference to the original immutable execution log, not a check-spec ID. */
export function checkRecordHash(check: Check): string { return digest(check) }

function validReceipt(check: ReusableCheck, allowed: AllowedCheck): boolean {
  const inputs = check.currentInputs, contract = validateDependencyContract(allowed)
  if (!inputs || !contract || !sha256(inputs.artifactHash) || !sha256(check.dependencyHash)
    || inputs.contractHash !== contractHash(allowed) || !Array.isArray(inputs.files)
    || inputs.files.length !== contract.inputs.length) return false
  if (!inputs.files.every((file, i) => file && file.path === contract.inputs[i]
    && ((file.hash === null && file.mode === null) || (sha256(file.hash) && Number.isInteger(file.mode)
      && file.mode !== null && file.mode >= 0 && file.mode <= 0o777)))) return false
  return check.dependencyHash === digest({ contractHash: inputs.contractHash, files: inputs.files })
}
function originalExecution(check: ReusableCheck, allowed: AllowedCheck): boolean {
  return execution(check) && check.exitCode === 0 && !check.interrupted && check.reusedFrom === undefined
    && check.sourceVersion === undefined && !!check.isolation
    && check.isolation.inputHash === check.currentInputs?.artifactHash && validReceipt(check, allowed)
}
/** Read-only projection for pipeline execution validation. Review always requires its own actual run. */
export function applicableValidationChecks(checks: readonly Check[], artifact: Artifact,
  allowed: readonly AllowedCheck[] = []): ReusableCheck[] {
  return (checks as readonly ReusableCheck[]).filter(check => {
    if (!execution(check) || check.interrupted || check.version !== artifact.id) return false
    const fixed = authorization(check, allowed)
    if (check.reusedFrom === undefined) {
      if (check.sourceVersion !== undefined || check.isolation?.inputHash !== artifact.hash) return false
      if (check.currentInputs !== undefined || check.dependencyHash !== undefined || fixed?.dependencies !== undefined) {
        return !!fixed && check.currentInputs?.artifactHash === artifact.hash && validReceipt(check, fixed)
      }
      return true
    }
    if (!fixed || check.isolation || check.exitCode !== 0 || check.currentInputs?.artifactHash !== artifact.hash
      || !validReceipt(check, fixed)) return false
    const source = [...checks].reverse().find(c => sameSpec(c, check) && execution(c)
      && (c as ReusableCheck).reusedFrom === undefined) as ReusableCheck | undefined
    return !!source && originalExecution(source, fixed) && check.sourceVersion === source.version
      && check.reusedFrom === checkRecordHash(source) && check.dependencyHash === source.dependencyHash
  })
}
/** Returns append-only records. Caller must bracket filesystem reads with an actual-artifact/tree check. */
export function reusableValidationRecords(specs: readonly CheckSpec[], artifact: Artifact, checks: readonly Check[],
  allowed: readonly AllowedCheck[], receipts: readonly (CheckDependencyReceipt | undefined)[]): ReusableCheck[] {
  const applicable = applicableValidationChecks(checks, artifact, allowed)
  const records: ReusableCheck[] = []
  for (const [i, spec] of specs.entries()) {
    if ([...applicable, ...records].some(check => sameSpec(check, spec))) continue
    const fixed = authorization(spec, allowed), receipt = receipts[i]
    if (!fixed || !receipt || receipt.currentInputs.artifactHash !== artifact.hash) continue
    const source = [...checks].reverse().find(c => sameSpec(c, spec) && execution(c)
      && (c as ReusableCheck).reusedFrom === undefined) as ReusableCheck | undefined
    if (!source || !originalExecution(source, fixed) || source.dependencyHash !== receipt.dependencyHash
      || !validReceipt({ ...source, ...receipt }, fixed)) continue
    const reusedFrom = checkRecordHash(source)
    records.push({ id: spec.id, command: spec.command, args: [...spec.args], version: artifact.id,
      at: new Date().toISOString(), purpose: 'execution', exitCode: 0,
      output: `复用既有检查，未重新执行；源版本 ${source.version}；源日志 ${reusedFrom}`,
      ...(source.configurationHash ? { configurationHash: source.configurationHash } : {}),
      ...structuredClone(receipt), reusedFrom, sourceVersion: source.version })
  }
  return records
}
