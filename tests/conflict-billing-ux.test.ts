import { describe, expect, it, vi } from 'vitest'
import { SyncConflictError, type ConflictDetails } from '../src/client/api.js'
import {
  BLAXEL_ACTIVE_GBS_UNIT_USD,
  billingCostTips,
  keepAliveHelpText,
  ttlHelpText,
} from '../src/client/billing-ux.js'
import {
  conflictChoiceLabel,
  conflictConfirmLabel,
  conflictDialogMessage,
  conflictDialogTitle,
  conflictResolverIntro,
  displayRecoveryPath,
  resolutionsForRetry,
} from '../src/client/conflict-ux.js'

const api = vi.hoisted(() => ({ moveLocal: vi.fn() }))

vi.mock('../src/client/api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/client/api.js')>()
  return { ...actual, moveBlaxelChangesLocal: api.moveLocal }
})

import { syncWithConflictUi } from '../src/client/BlaxelSandboxBanner.js'

function conflict(partial: Partial<ConflictDetails> & Pick<ConflictDetails, 'files' | 'recoveryPath'>): ConflictDetails {
  return {
    code: 'conflict',
    message: partial.message ?? 'conflict',
    recoveryPath: partial.recoveryPath,
    files: partial.files,
  }
}

describe('conflict UX copy helpers', () => {
  it('humanizes choice badges and shortens recovery paths', () => {
    expect(conflictChoiceLabel('local')).toBe('Keep local')
    expect(conflictChoiceLabel('remote')).toBe('Keep remote')
    expect(conflictChoiceLabel('content')).toBe('Manual merge')
    expect(conflictChoiceLabel(undefined)).toBe('Keep local')
    expect(displayRecoveryPath('/repo/.git/dsh-blaxel/sandbox-20261201-abc/changes.patch'))
      .toBe('.git/dsh-blaxel/sandbox-20261201-abc/changes.patch')
    expect(displayRecoveryPath('C:\\w\\.git\\dsh-blaxel\\sandbox-1\\changes.patch'))
      .toBe('.git/dsh-blaxel/sandbox-1/changes.patch')
    expect(displayRecoveryPath('/tmp/orphan.patch')).toBe('/tmp/orphan.patch')
  })

  it('explains empty vs listed conflict states and retry payloads', () => {
    expect(conflictResolverIntro(0)).toContain('merge the recovery patch offline')
    expect(conflictResolverIntro(2)).toContain('Unresolved paths default to Keep local')
    expect(conflictDialogTitle(2, 1)).toBe('Resolve file conflicts')
    expect(conflictDialogTitle(2, 2)).toBe('Still conflicting (2 paths)')
    expect(conflictDialogTitle(0, 2)).toBe('Still conflicting')
    expect(conflictConfirmLabel(0, 1)).toBe('Retry Move back')
    expect(conflictConfirmLabel(1, 2)).toBe('Apply again')

    const empty = conflict({ recoveryPath: '/r/.git/dsh-blaxel/x/changes.patch', files: [] })
    expect(conflictDialogMessage(empty, 1)).toContain('.git/dsh-blaxel/x/changes.patch')
    expect(resolutionsForRetry(empty, [])).toBeUndefined()

    const listed = conflict({
      recoveryPath: '/r/.git/dsh-blaxel/y/changes.patch',
      files: [{ path: 'a.txt' }],
    })
    const chosen = [{ path: 'a.txt', action: 'remote' as const }]
    expect(resolutionsForRetry(listed, chosen)).toEqual(chosen)
    expect(conflictDialogMessage(listed, 2)).toContain('1 path remains')
  })
})

describe('billing UX helpers', () => {
  it('states the public active GB·s unit and the keepAlive / short-TTL triad without inventing other prices', () => {
    expect(BLAXEL_ACTIVE_GBS_UNIT_USD).toBe(0.0000115)
    const tips = billingCostTips()
    expect(tips).toContain(`$${String(BLAXEL_ACTIVE_GBS_UNIT_USD)}/GB·s`)
    expect(tips).toContain('Turn off Keep cloud host active')
    expect(tips).toContain('short Maximum lifetime')
    expect(tips).toContain('Move back or Discard')
    expect(tips).toMatch(/keepAlive idle/i)
    expect(ttlHelpText()).toContain('concurrent-slot freer')
    expect(keepAliveHelpText()).toContain('Does not extend TTL')
  })
})

describe('syncWithConflictUi', () => {
  it('retries with resolutions after a 409, then succeeds', async () => {
    api.moveLocal.mockReset()
      .mockRejectedValueOnce(new SyncConflictError(conflict({
        recoveryPath: '/repo/.git/dsh-blaxel/s/changes.patch',
        files: [{ path: 'notes.txt', local: 'L', remote: 'R' }],
        message: 'first conflict',
      })))
      .mockResolvedValueOnce(undefined)

    const confirm = vi.fn(async (request: { title: string; confirmLabel: string; details?: unknown }) => {
      expect(request.title).toBe('Resolve file conflicts')
      expect(request.confirmLabel).toBe('Apply choices and retry')
      expect(request.details).toBeTruthy()
      return true
    })

    await expect(syncWithConflictUi('session-1', confirm, 'hash-1')).resolves.toBe('done')
    expect(api.moveLocal).toHaveBeenCalledTimes(2)
    expect(api.moveLocal.mock.calls[1]?.[2]).toEqual([{ path: 'notes.txt', action: 'local' }])
  })

  it('retries empty-path conflicts without resolutions after offline-merge confirm', async () => {
    api.moveLocal.mockReset()
      .mockRejectedValueOnce(new SyncConflictError(conflict({
        recoveryPath: '/repo/.git/dsh-blaxel/e/changes.patch',
        files: [],
        message: 'unlisted paths',
      })))
      .mockResolvedValueOnce(undefined)

    const confirm = vi.fn(async (request: { confirmLabel: string }) => {
      expect(request.confirmLabel).toBe('Retry Move back')
      return true
    })

    await expect(syncWithConflictUi('session-2', confirm, undefined)).resolves.toBe('done')
    expect(api.moveLocal.mock.calls[1]?.[2]).toBeUndefined()
  })

  it('surfaces a clearer error when a non-conflict failure happens after Apply', async () => {
    api.moveLocal.mockReset()
      .mockRejectedValueOnce(new SyncConflictError(conflict({
        recoveryPath: '/repo/.git/dsh-blaxel/f/changes.patch',
        files: [{ path: 'a.ts' }],
      })))
      .mockRejectedValueOnce(new Error('patch truncated'))

    const confirm = vi.fn(async () => true)
    await expect(syncWithConflictUi('session-3', confirm, 'h')).rejects.toThrow(/Conflict apply failed: patch truncated/)
  })

  it('stops when the user cancels the conflict dialog', async () => {
    api.moveLocal.mockReset().mockRejectedValueOnce(new SyncConflictError(conflict({
      recoveryPath: '/repo/.git/dsh-blaxel/c/changes.patch',
      files: [{ path: 'x.md' }],
    })))
    const confirm = vi.fn(async () => false)
    await expect(syncWithConflictUi('session-4', confirm, undefined)).resolves.toBe('cancelled')
    expect(api.moveLocal).toHaveBeenCalledTimes(1)
  })
})
