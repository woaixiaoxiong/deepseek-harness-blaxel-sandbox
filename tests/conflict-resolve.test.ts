import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import { SandboxConflictError } from '../src/web/conflict.js'
import { applySandboxPatch } from '../src/web/local-sync.js'

const execFileAsync = promisify(execFile)
const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { force: true, recursive: true })))
})

async function repository(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-conflict-resolve-'))
  roots.push(root)
  await execFileAsync('git', ['-C', root, 'init', '--quiet'])
  await writeFile(join(root, 'feature.txt'), 'before\n')
  await execFileAsync('git', ['-C', root, 'add', 'feature.txt'])
  await execFileAsync('git', ['-C', root, '-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '--quiet', '-m', 'baseline'])
  return root
}

const patch = {
  commit: 'sandbox-baseline',
  text: 'diff --git a/feature.txt b/feature.txt\nindex 9c59e24..f2f0e75 100644\n--- a/feature.txt\n+++ b/feature.txt\n@@ -1 +1 @@\n-before\n+after\n',
  bytes: 139,
  truncated: false,
  checkedAt: new Date().toISOString(),
}

describe('conflict resolutions on apply', () => {
  it('throws SandboxConflictError without mutating local files', async () => {
    const root = await repository()
    await writeFile(join(root, 'feature.txt'), 'local edit\n')
    const failure = await applySandboxPatch(root, patch).then(() => undefined, error => error)
    expect(failure).toBeInstanceOf(SandboxConflictError)
    expect((failure as SandboxConflictError).recoveryPath).toContain(`${join(root, '.git', 'dsh-blaxel')}`)
    expect(await readFile(join(root, 'feature.txt'), 'utf8')).toBe('local edit\n')
  })

  it('keeps local when the GUI chooses local and skips that path', async () => {
    const root = await repository()
    await writeFile(join(root, 'feature.txt'), 'local edit\n')
    await applySandboxPatch(root, patch, {
      resolutions: [{ path: 'feature.txt', action: 'local' }],
      readRemote: async () => 'after\n',
    })
    expect(await readFile(join(root, 'feature.txt'), 'utf8')).toBe('local edit\n')
  })

  it('writes remote when the GUI chooses remote', async () => {
    const root = await repository()
    await writeFile(join(root, 'feature.txt'), 'local edit\n')
    await applySandboxPatch(root, patch, {
      resolutions: [{ path: 'feature.txt', action: 'remote' }],
      readRemote: async () => 'after\n',
    })
    expect(await readFile(join(root, 'feature.txt'), 'utf8')).toBe('after\n')
  })

  it('writes a manual merge when the GUI supplies content', async () => {
    const root = await repository()
    await writeFile(join(root, 'feature.txt'), 'local edit\n')
    await applySandboxPatch(root, patch, {
      resolutions: [{ path: 'feature.txt', action: 'content', content: 'merged\n' }],
    })
    expect(await readFile(join(root, 'feature.txt'), 'utf8')).toBe('merged\n')
  })
})
