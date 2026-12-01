import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { DivergencePatch } from './divergence.js'

/** One path that Move back could not apply automatically. */
export interface ConflictFile {
  path: string
  /** Current bytes on the laptop, when the path still exists. */
  local?: string
  /** Sandbox / patch side, when readable as UTF-8 text. */
  remote?: string
  /** True when either side is missing or not valid UTF-8 for the editor. */
  binary?: boolean
}

export interface ConflictDetails {
  code: 'conflict'
  recoveryPath: string
  files: ConflictFile[]
  message: string
}

/** Explicit per-path choice before a fail-closed retry. */
export type ConflictResolutionAction = 'local' | 'remote' | 'content'

export interface ConflictResolution {
  path: string
  action: ConflictResolutionAction
  /** Required when action is `content`. */
  content?: string
}

export class SandboxConflictError extends Error {
  readonly code = 'conflict' as const
  readonly recoveryPath: string
  readonly files: string[]

  constructor(message: string, recoveryPath: string, files: string[]) {
    super(message)
    this.name = 'SandboxConflictError'
    this.recoveryPath = recoveryPath
    this.files = files
  }

  toJSON(): ConflictDetails {
    return {
      code: 'conflict',
      recoveryPath: this.recoveryPath,
      files: this.files.map(path => ({ path })),
      message: this.message,
    }
  }
}

export function isSandboxConflictError(error: unknown): error is SandboxConflictError {
  return error instanceof SandboxConflictError
}

/** Paths touched by a Git patch (`git apply --numstat -z` style records). */
export function conflictPathsFromNumstat(numstat: string): string[] {
  const records = numstat.split('\0')
  const targets: string[] = []
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index]
    const firstTab = record.indexOf('\t')
    const secondTab = firstTab === -1 ? -1 : record.indexOf('\t', firstTab + 1)
    if (secondTab === -1) continue
    const path = record.slice(secondTab + 1)
    if (path !== '') {
      targets.push(path)
      continue
    }
    if (records[index + 1] !== undefined && records[index + 1] !== '') targets.push(records[index += 1])
    if (records[index + 1] !== undefined && records[index + 1] !== '') targets.push(records[index += 1])
  }
  return [...new Set(targets)]
}

/**
 * Split a unified / binary Git patch into per-path fragments so keep-local can
 * omit only the conflicting files while the rest still apply.
 */
export function splitPatchByPath(text: string): Map<string, string> {
  const map = new Map<string, string>()
  if (text === '') return map
  const parts = text.split(/(?=^diff --git )/m).filter(part => part.length > 0)
  for (const part of parts) {
    const header = /^diff --git (?:a\/(.+?)|\"a\/(.+?)\") (?:b\/(.+)|\"b\/(.+)\")/m.exec(part)
    const path = header?.[3] ?? header?.[4] ?? header?.[1] ?? header?.[2]
    if (path === undefined || path === '') continue
    const previous = map.get(path)
    map.set(path, previous === undefined ? part : `${previous}${part.endsWith('\n') ? '' : '\n'}${part}`)
  }
  return map
}

export function joinPatchParts(parts: Iterable<string>): string {
  let text = ''
  for (const part of parts) {
    if (part === '') continue
    text += part.endsWith('\n') ? part : `${part}\n`
  }
  return text
}

/** Parse GUI resolutions. When `expectedPaths` is set, every listed conflict must be covered. */
export function validateConflictResolutions(value: unknown, expectedPaths?: string[]): ConflictResolution[] {
  if (!Array.isArray(value) || value.length === 0) throw new Error('Conflict resolutions must be a non-empty array')
  const expected = expectedPaths === undefined ? undefined : new Set(expectedPaths)
  const seen = new Set<string>()
  const resolutions: ConflictResolution[] = []
  for (const item of value) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) throw new Error('Each conflict resolution must be an object')
    const row = item as Record<string, unknown>
    if (typeof row.path !== 'string' || row.path === '' || row.path.includes('\0') || row.path.length > 4096) {
      throw new Error('Each conflict resolution needs a valid path')
    }
    if (expected !== undefined && !expected.has(row.path)) throw new Error(`Unexpected conflict path: ${row.path}`)
    if (seen.has(row.path)) throw new Error(`Duplicate conflict path: ${row.path}`)
    seen.add(row.path)
    if (row.action !== 'local' && row.action !== 'remote' && row.action !== 'content') {
      throw new Error('Conflict action must be local, remote, or content')
    }
    if (row.action === 'content') {
      if (typeof row.content !== 'string' || row.content.length > 2 * 1024 * 1024 || row.content.includes('\0')) {
        throw new Error('Manual merges must be text under 2 MiB')
      }
      resolutions.push({ path: row.path, action: 'content', content: row.content })
    } else {
      resolutions.push({ path: row.path, action: row.action })
    }
  }
  if (expected !== undefined) {
    for (const path of expected) {
      if (!seen.has(path)) throw new Error(`Resolve every conflicting file before retrying (${path})`)
    }
  }
  return resolutions
}

/** Read local UTF-8 text when possible; binary / missing → flags only. */
export async function readLocalConflictSide(repoRoot: string, relativePath: string): Promise<Pick<ConflictFile, 'local' | 'binary'>> {
  try {
    const bytes = await readFile(join(repoRoot, relativePath))
    if (bytes.includes(0)) return { binary: true }
    return { local: bytes.toString('utf8') }
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return {}
    throw error
  }
}

export async function writeResolvedContent(repoRoot: string, relativePath: string, content: string): Promise<void> {
  const absolute = join(repoRoot, relativePath)
  await mkdir(dirname(absolute), { recursive: true })
  await writeFile(absolute, content, { encoding: 'utf8', mode: 0o600 })
}

export async function removeResolvedPath(repoRoot: string, relativePath: string): Promise<void> {
  await rm(join(repoRoot, relativePath), { force: true })
}

/** Build the conflict payload shown in the GUI (paths + optional sides). */
export async function enrichConflictDetails(
  repoRoot: string,
  error: SandboxConflictError,
  readRemote?: (path: string) => Promise<string | undefined>,
): Promise<ConflictDetails> {
  const files: ConflictFile[] = []
  for (const path of error.files) {
    const localSide = await readLocalConflictSide(repoRoot, path)
    let remote: string | undefined
    let binary = localSide.binary === true
    if (readRemote !== undefined) {
      try {
        remote = await readRemote(path)
      } catch {
        binary = true
      }
    }
    files.push({
      path,
      ...(localSide.local === undefined ? {} : { local: localSide.local }),
      ...(remote === undefined ? {} : { remote }),
      ...(binary || (localSide.local === undefined && remote === undefined) ? { binary: true } : {}),
    })
  }
  return {
    code: 'conflict',
    recoveryPath: error.recoveryPath,
    files,
    message: error.message,
  }
}

export function patchForResolutions(patch: DivergencePatch, resolutions: ConflictResolution[]): DivergencePatch {
  const resolved = new Set(resolutions.map(item => item.path))
  const parts = splitPatchByPath(patch.text)
  const keep: string[] = []
  for (const [path, part] of parts) {
    // Resolved paths were already written (remote/content) or intentionally kept local.
    if (resolved.has(path)) continue
    keep.push(part)
  }
  const text = joinPatchParts(keep)
  return { ...patch, text, bytes: Buffer.byteLength(text) }
}
