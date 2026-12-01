import type { ConflictDetails, ConflictResolution } from './api.js'

export type ConflictChoice = ConflictResolution['action']

const CHOICE_LABELS: Record<ConflictChoice, string> = {
  local: 'Keep local',
  remote: 'Keep remote',
  content: 'Manual merge',
}

/** Human label for the per-path choice badge (not the raw action id). */
export function conflictChoiceLabel(action: ConflictChoice | undefined): string {
  return CHOICE_LABELS[action ?? 'local']
}

/**
 * Prefer a repo-relative recovery path for UI (`.git/dsh-blaxel/.../changes.patch`).
 * Absolute paths stay available via `title` / clipboard.
 */
export function displayRecoveryPath(recoveryPath: string): string {
  const normalized = recoveryPath.replaceAll('\\', '/')
  const marker = '/.git/dsh-blaxel/'
  const index = normalized.lastIndexOf(marker)
  if (index === -1) return recoveryPath
  return normalized.slice(index + 1)
}

export function conflictResolverIntro(fileCount: number): string {
  if (fileCount === 0) {
    return 'Local files were not changed. Conflicting paths could not be listed for the in-app editor — merge the recovery patch offline into this worktree, then retry Move back. The sandbox stays available.'
  }
  return 'Local files were not changed. Unresolved paths default to Keep local. Choose Keep local, Keep remote, or Manual merge for each path, then apply to retry. The sandbox stays available.'
}

export function conflictDialogTitle(fileCount: number, attempt: number): string {
  if (attempt <= 1) return 'Resolve file conflicts'
  if (fileCount === 0) return 'Still conflicting'
  return `Still conflicting (${String(fileCount)} path${fileCount === 1 ? '' : 's'})`
}

export function conflictDialogMessage(conflict: ConflictDetails, attempt: number): string {
  const recovery = displayRecoveryPath(conflict.recoveryPath)
  if (conflict.files.length === 0) {
    return attempt <= 1
      ? `Nothing was written locally. Review the recovery patch (${recovery}), merge offline if needed, then retry Move back. The sandbox stays available.`
      : `Apply still could not finish. Review ${recovery}, finish the offline merge, then retry. The sandbox stays available.`
  }
  if (attempt <= 1) {
    return 'Nothing was written locally. Pick Keep local, Keep remote, or Manual merge for each path, then apply to retry. The sandbox stays available.'
  }
  const count = conflict.files.length
  const remain = count === 1 ? '1 path remains' : `${String(count)} paths remain`
  return `Previous choices did not clear every conflict (${remain}). Adjust Keep local / Keep remote / Manual merge and apply again. Recovery: ${recovery}.`
}

export function conflictConfirmLabel(fileCount: number, attempt: number): string {
  if (fileCount === 0) return attempt <= 1 ? 'Retry Move back' : 'Retry again'
  return attempt <= 1 ? 'Apply choices and retry' : 'Apply again'
}

/** Empty path list → retry without resolutions (offline merge); otherwise send GUI choices. */
export function resolutionsForRetry(
  conflict: ConflictDetails,
  chosen: ConflictResolution[],
): ConflictResolution[] | undefined {
  if (conflict.files.length === 0) return undefined
  return chosen
}
