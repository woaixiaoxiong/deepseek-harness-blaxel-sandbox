import { execFile } from 'node:child_process'
import { lstat, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import {
  SandboxConflictError,
  conflictPathsFromNumstat,
  patchForResolutions,
  removeResolvedPath,
  splitPatchByPath,
  writeResolvedContent,
  type ConflictResolution,
} from './conflict.js'
import type { DivergencePatch } from './divergence.js'
import { inspectGitWorkspace } from './workspace-snapshot.js'

const execFileAsync = promisify(execFile)
const MAX_GIT_OUTPUT_BYTES = 4 * 1024 * 1024
const MODE_HEADER = /^(?:new file mode|deleted file mode|old mode|new mode)[ \t]+([0-7]+)/
const INDEX_HEADER = /^index[ \t]+[0-9a-f]+\.\.[0-9a-f]+[ \t]+([0-7]+)/i
const TRANSFER_HEADER = /^(?:copy|rename)[ \t]+(?:from|to)(?:[ \t]|$)/
const SYMLINK_MODE = 0o120000
const TYPE_MASK = 0o170000

/** A guest patch must never introduce or rewrite a host-followed symlink. */
export function assertSafeSandboxPatch(text: string): void {
  for (const line of text.split('\n')) {
    if (TRANSFER_HEADER.test(line)) {
      throw new Error('Sandbox changes include a copy or rename, so nothing was applied locally')
    }
    const encoded = MODE_HEADER.exec(line)?.[1] ?? INDEX_HEADER.exec(line)?.[1]
    if (encoded !== undefined && (Number.parseInt(encoded, 8) & TYPE_MASK) === SYMLINK_MODE) {
      throw new Error('Sandbox changes include a symbolic link, so nothing was applied locally')
    }
  }
}

function parsePatchTargets(numstat: string): string[] {
  return conflictPathsFromNumstat(numstat)
}

const GIT_TIMEOUT_MS = 15_000

async function assertSafeHostTargets(repoRoot: string, patchPath: string): Promise<void> {
  const { stdout } = await execFileAsync('git', [
    '-C', repoRoot,
    'apply',
    '--numstat',
    '-z',
    '--binary',
    patchPath,
  ], { encoding: 'utf8', maxBuffer: MAX_GIT_OUTPUT_BYTES, timeout: GIT_TIMEOUT_MS })
  for (const target of parsePatchTargets(stdout)) {
    const absolute = resolve(repoRoot, target)
    const local = relative(repoRoot, absolute)
    if (local === '' || local === '..' || local.startsWith(`..${sep}`) || isAbsolute(local)) {
      throw new Error('Sandbox changes target a path outside the original worktree')
    }
    let current = repoRoot
    for (const part of local.split(sep)) {
      current = join(current, part)
      try {
        if ((await lstat(current)).isSymbolicLink()) {
          throw new Error('Sandbox changes target a symbolic link, so nothing was applied locally')
        }
      } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'ENOENT') break
        throw error
      }
    }
  }
}

async function patchAlreadyApplied(repoRoot: string, patchPath: string): Promise<boolean> {
  try {
    await execFileAsync('git', [
      '-C', repoRoot,
      'apply',
      '--reverse',
      '--check',
      '--binary',
      '--whitespace=nowarn',
      patchPath,
    ], { encoding: 'utf8', maxBuffer: MAX_GIT_OUTPUT_BYTES, timeout: GIT_TIMEOUT_MS })
    return true
  } catch {
    return false
  }
}

async function gitApply(repoRoot: string, patchPath: string, check: boolean): Promise<void> {
  try {
    await execFileAsync('git', [
      '-C', repoRoot,
      'apply',
      ...(check ? ['--check'] : []),
      '--binary',
      '--whitespace=nowarn',
      patchPath,
    ], { encoding: 'utf8', maxBuffer: MAX_GIT_OUTPUT_BYTES, timeout: GIT_TIMEOUT_MS })
  } catch (error) {
    if (error instanceof Error && 'killed' in error && (error as { killed?: boolean }).killed) {
      throw new Error('Git apply timed out while checking sandbox changes')
    }
    const detail = error instanceof Error && 'stderr' in error && typeof error.stderr === 'string'
      ? error.stderr.replaceAll(/\s+/g, ' ').trim().slice(0, 400)
      : ''
    throw new Error(check
      ? `Local files changed since this sandbox started, so nothing was applied${detail === '' ? '' : `: ${detail}`}`
      : `The sandbox patch could not be applied locally${detail === '' ? '' : `: ${detail}`}`)
  }
}

/**
 * Keeps a conflicting patch inside the repository's private Git directory so the
 * work is never lost when the automatic transfer has to fail closed. The Git
 * directory is resolved through git itself so linked worktrees are handled.
 */
async function preserveConflictingPatch(repoRoot: string, patch: DivergencePatch): Promise<string> {
  const { stdout } = await execFileAsync('git', ['-C', repoRoot, 'rev-parse', '--absolute-git-dir'], {
    encoding: 'utf8',
    maxBuffer: MAX_GIT_OUTPUT_BYTES,
    timeout: GIT_TIMEOUT_MS,
  })
  const directory = join(stdout.trim(), 'dsh-blaxel')
  await mkdir(directory, { mode: 0o700, recursive: true })
  const stamp = patch.checkedAt.replaceAll(/[^0-9A-Za-z]/g, '').slice(0, 14)
  const recovery = await mkdtemp(join(directory, `sandbox-${stamp}-`))
  const path = join(recovery, 'changes.patch')
  await writeFile(path, patch.text, { encoding: 'utf8', mode: 0o600 })
  return path
}

export interface ApplySandboxPatchOptions {
  /** Explicit keep-local / keep-remote / manual merge choices from the conflict GUI. */
  resolutions?: ConflictResolution[]
  /** Sandbox (or reconstructed) UTF-8 contents for keep-remote / preview. */
  readRemote?: (path: string) => Promise<string | undefined>
}

async function applyExplicitResolutions(
  repoRoot: string,
  resolutions: ConflictResolution[],
  readRemote: ((path: string) => Promise<string | undefined>) | undefined,
): Promise<void> {
  for (const resolution of resolutions) {
    if (resolution.action === 'local') continue
    if (resolution.action === 'content') {
      await writeResolvedContent(repoRoot, resolution.path, resolution.content ?? '')
      continue
    }
    if (readRemote === undefined) throw new Error(`Could not read the sandbox copy of ${resolution.path}`)
    const remote = await readRemote(resolution.path)
    if (remote === undefined) await removeResolvedPath(repoRoot, resolution.path)
    else await writeResolvedContent(repoRoot, resolution.path, remote)
  }
}

/** Conflict-checks and applies one bounded sandbox patch to its original worktree. */
export async function applySandboxPatch(
  repoRoot: string,
  patch: DivergencePatch,
  options: ApplySandboxPatchOptions = {},
): Promise<void> {
  if (patch.truncated) throw new Error('Sandbox changes exceed the automatic 1 MiB patch limit')
  if (patch.text === '') return
  assertSafeSandboxPatch(patch.text)
  const workspace = await inspectGitWorkspace(repoRoot)
  const working = options.resolutions === undefined ? patch : patchForResolutions(patch, options.resolutions)
  if (options.resolutions !== undefined) {
    await applyExplicitResolutions(workspace.repoRoot, options.resolutions, options.readRemote)
  }
  if (working.text === '') return
  const directory = await mkdtemp(join(tmpdir(), 'dsh-blaxel-sync-'))
  const patchPath = join(directory, 'sandbox.patch')
  try {
    await writeFile(patchPath, working.text, { encoding: 'utf8', mode: 0o600 })
    await assertSafeHostTargets(workspace.repoRoot, patchPath)
    try {
      await gitApply(workspace.repoRoot, patchPath, true)
    } catch (error) {
      if (await patchAlreadyApplied(workspace.repoRoot, patchPath)) return
      const kept = await preserveConflictingPatch(workspace.repoRoot, patch)
      const detail = error instanceof Error ? error.message : String(error)
      let files = [...splitPatchByPath(working.text).keys()]
      if (files.length === 0) {
        const named = /(?:error:\s+)?(?:[^\n]*?[:\s])?([^\s:]+\.[A-Za-z0-9_.-]+)/.exec(detail)
        if (named !== null) files = [named[1]!.replaceAll('\\', '/')]
      }
      throw new SandboxConflictError(
        `${detail}. The sandbox changes were saved to ${kept}; `
        + 'the sandbox is still running. Review the saved patch and resolve the conflict before retrying. '
        + 'If you have already merged every sandbox change locally, retry Move back to local to finish restoring the session.',
        kept,
        files,
      )
    }
    await gitApply(workspace.repoRoot, patchPath, false)
  } finally {
    await rm(directory, { force: true, recursive: true })
  }
}
