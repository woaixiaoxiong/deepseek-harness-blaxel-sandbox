import { describe, expect, it } from 'vitest'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import { migratePersistedBindingRoots } from '../src/cloud/binding-migrate.js'
import { relocatePath } from '../src/cloud/path-roots.js'
import { migrateFrozenTranscriptRoots } from '../src/cloud-host/session-migrate.js'
import type { CloudFrozenTranscript } from '../src/cloud-host/provider.js'
import type { PersistedSandboxBinding } from '../src/session-runtime/binding-store.js'

function frozen(relatedCwd: string, rootCwd = '/workspace'): CloudFrozenTranscript {
  const root = Session.create(SessionId('root'))
  const child = Session.create(SessionId('child'), undefined, {
    ...root.header,
    id: SessionId('child'),
    parentSession: root.id,
    cwd: relatedCwd,
  })
  return {
    session: { meta: { ...root.header, cwd: rootCwd }, events: [], inheritedEventCount: root.inheritedEventCount },
    related: [{ meta: child.header, events: [], inheritedEventCount: child.inheritedEventCount }],
  }
}

function binding(sourceRoot: string, repoRoot = sourceRoot, cwd = sourceRoot): PersistedSandboxBinding {
  return {
    sessionId: 'session-1',
    sandboxName: 'dsh-abc',
    cwd: '/workspace',
    workspaceRoot: '/workspace',
    sourceRoot,
    startedAt: 1,
    workspace: 'ws',
    environment: 'development',
    provenance: {
      repoRoot,
      cwd,
      remoteCwd: '/workspace',
      fileCount: 1,
      skippedSensitive: 0,
      archiveBytes: 10,
    },
  }
}

describe('relocatePath', () => {
  it('keeps POSIX destinations POSIX even when the process could be win32-style', () => {
    expect(relocatePath('/workspace/app', '/workspace', '/local/project')).toBe('/local/project/app')
    expect(relocatePath('/workspace', '/workspace', '/local/project')).toBe('/local/project')
  })

  it('maps POSIX remote roots onto Windows local roots without inventing a drive on the relative join', () => {
    expect(relocatePath('/workspace/app', '/workspace', 'C:\\Users\\tt\\project')).toBe('C:\\Users\\tt\\project\\app')
    expect(relocatePath('/workspace/packages/nested', '/workspace', 'D:\\work')).toBe('D:\\work\\packages\\nested')
  })

  it('remaps Windows local roots onto Windows destinations', () => {
    expect(relocatePath('C:\\Users\\a\\repo\\app', 'C:\\Users\\a\\repo', 'D:\\checkout')).toBe('D:\\checkout\\app')
  })

  it('fails closed for escapes under both POSIX and Windows semantics', () => {
    expect(() => relocatePath('/elsewhere', '/workspace', '/local/project')).toThrow('outside this project')
    expect(() => relocatePath('C:\\Users\\a\\other', 'C:\\Users\\a\\repo', 'D:\\checkout')).toThrow('outside this project')
    expect(() => relocatePath('/workspace/../etc', '/workspace', '/local/project')).toThrow('outside this project')
  })
})

describe('migrateFrozenTranscriptRoots', () => {
  it('relocates related session cwds and keeps session ids', () => {
    const result = migrateFrozenTranscriptRoots(frozen('/workspace/app'), '/workspace', '/local/project')
    expect(result.session.meta.id).toBe('root')
    expect(result.session.meta.cwd).toBe('/workspace')
    expect(result.related[0].meta.id).toBe('child')
    expect(result.related[0].meta.cwd).toBe('/local/project/app')
  })

  it('relocates onto a Windows sourceRoot the same way a Move-back client would', () => {
    const result = migrateFrozenTranscriptRoots(frozen('/workspace/app'), '/workspace', 'C:\\Users\\tt\\Documents\\repo')
    expect(result.related[0].meta.cwd).toBe('C:\\Users\\tt\\Documents\\repo\\app')
  })

  it('fails closed when a related cwd escapes the source root', () => {
    expect(() => migrateFrozenTranscriptRoots(frozen('/elsewhere'), '/workspace', '/local/project'))
      .toThrow('outside this project')
    expect(() => migrateFrozenTranscriptRoots(frozen('/elsewhere'), '/workspace', 'C:\\local\\project'))
      .toThrow('outside this project')
  })

  it('is a no-op when roots match', () => {
    const input = frozen('/workspace/app')
    expect(migrateFrozenTranscriptRoots(input, '/workspace', '/workspace')).toBe(input)
  })
})

describe('migratePersistedBindingRoots', () => {
  it('remaps local provenance paths and keeps remote host identity', () => {
    const migrated = migratePersistedBindingRoots(
      binding('/Users/a/repo', '/Users/a/repo', '/Users/a/repo/app'),
      '/Users/b/checkout',
    )
    expect(migrated.sessionId).toBe('session-1')
    expect(migrated.sandboxName).toBe('dsh-abc')
    expect(migrated.workspaceRoot).toBe('/workspace')
    expect(migrated.cwd).toBe('/workspace')
    expect(migrated.sourceRoot).toBe('/Users/b/checkout')
    expect(migrated.provenance.repoRoot).toBe('/Users/b/checkout')
    expect(migrated.provenance.cwd).toBe('/Users/b/checkout/app')
    expect(migrated.provenance.remoteCwd).toBe('/workspace')
  })

  it('remaps a Windows worktree onto another Windows root', () => {
    const migrated = migratePersistedBindingRoots(
      binding('C:\\Users\\a\\repo', 'C:\\Users\\a\\repo', 'C:\\Users\\a\\repo\\pkg'),
      'D:\\work\\repo',
    )
    expect(migrated.sourceRoot).toBe('D:\\work\\repo')
    expect(migrated.provenance.cwd).toBe('D:\\work\\repo\\pkg')
  })

  it('fails closed when provenance escapes the previous source root', () => {
    expect(() => migratePersistedBindingRoots(
      binding('/Users/a/repo', '/Users/a/other', '/Users/a/other/app'),
      '/Users/b/checkout',
    )).toThrow('outside this project')
  })

  it('rejects a relative next source root', () => {
    expect(() => migratePersistedBindingRoots(binding('/Users/a/repo'), 'relative/repo'))
      .toThrow('absolute path')
  })
})
