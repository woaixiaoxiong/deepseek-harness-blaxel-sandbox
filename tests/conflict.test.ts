import { describe, expect, it } from 'vitest'
import {
  SandboxConflictError,
  joinPatchParts,
  patchForResolutions,
  splitPatchByPath,
  validateConflictResolutions,
} from '../src/web/conflict.js'

describe('conflict patch helpers', () => {
  const twoFilePatch = [
    'diff --git a/feature.txt b/feature.txt\nindex 9c59e24..f2f0e75 100644\n--- a/feature.txt\n+++ b/feature.txt\n@@ -1 +1 @@\n-before\n+after\n',
    'diff --git a/notes.txt b/notes.txt\nindex 1111111..2222222 100644\n--- a/notes.txt\n+++ b/notes.txt\n@@ -1 +1 @@\n-old\n+new\n',
  ].join('')

  it('splits and rejoins per-path patch fragments', () => {
    const parts = splitPatchByPath(twoFilePatch)
    expect([...parts.keys()]).toEqual(['feature.txt', 'notes.txt'])
    expect(joinPatchParts(parts.values())).toContain('feature.txt')
    expect(joinPatchParts(parts.values())).toContain('notes.txt')
  })

  it('drops resolved paths from the remaining apply patch', () => {
    const next = patchForResolutions(
      { commit: 'c', text: twoFilePatch, bytes: twoFilePatch.length, truncated: false, checkedAt: '2026-12-01T00:00:00.000Z' },
      [{ path: 'feature.txt', action: 'local' }],
    )
    expect(next.text).toContain('notes.txt')
    expect(next.text).not.toContain('feature.txt')
  })

  it('requires a non-empty resolution list with valid actions', () => {
    expect(() => validateConflictResolutions([])).toThrow('non-empty')
    expect(() => validateConflictResolutions([{ path: 'a.txt', action: 'nope' }])).toThrow('local, remote, or content')
    expect(validateConflictResolutions([{ path: 'a.txt', action: 'remote' }])).toEqual([{ path: 'a.txt', action: 'remote' }])
    expect(() => validateConflictResolutions([{ path: 'a.txt', action: 'local' }], ['a.txt', 'b.txt'])).toThrow('b.txt')
  })

  it('serializes SandboxConflictError for the 409 payload', () => {
    const error = new SandboxConflictError('nothing was applied', '/tmp/recovery/changes.patch', ['feature.txt'])
    expect(error.toJSON()).toMatchObject({
      code: 'conflict',
      recoveryPath: '/tmp/recovery/changes.patch',
      files: [{ path: 'feature.txt' }],
    })
  })
})
