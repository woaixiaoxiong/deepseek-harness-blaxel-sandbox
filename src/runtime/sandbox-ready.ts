/**
 * Preparing-stuck policy for Blaxel sandbox create (P1.5).
 *
 * Contract: a host that stays preparing can be deleted and recreated for the
 * same session id. Create options also ask the SDK to cancel a slow create.
 */

/** Blaxel create `timeout` is whole seconds in 1..50. */
export const SANDBOX_CREATE_TIMEOUT_SECONDS = 50

/** How long we poll after create if status is still deploying / preparing. */
export const SANDBOX_DEPLOY_WAIT_MS = 120_000

/** Bound cloud.phase=preparing (boot / health) wall-clock budget. */
export const CLOUD_PREPARING_TIMEOUT_MS = 360_000

/** Status poll surfaces a stuck hint after this many ms in preparing. */
export const PREPARING_STUCK_HINT_MS = 120_000

const PENDING = new Set(['DEPLOYING', 'PENDING', 'PREPARING', 'CREATING', 'STARTING'])

export function sandboxStatusNeedsWait(status: string | undefined): boolean {
  if (status === undefined || status === '') return false
  return PENDING.has(String(status).toUpperCase())
}

export function sandboxStatusFailed(status: string | undefined): boolean {
  return /^(FAILED|TERMINATED|TERMINATING|DELETING|DELETED)$/i.test(String(status ?? ''))
}

export function sandboxStatusDeployed(status: string | undefined): boolean {
  const value = String(status ?? '').toUpperCase()
  return value === 'DEPLOYED' || value === 'READY'
}

export function preparingStuckMessage(kind: 'create' | 'boot', waitedMs: number): string {
  const seconds = Math.round(waitedMs / 1000)
  if (kind === 'create') {
    return `The sandbox stayed preparing longer than ${seconds}s and was deleted. Retry Move; the same session id will get a new host.`
  }
  return `The cloud host stayed preparing longer than ${seconds}s and was deleted. Retry Move; the same session id will get a new host.`
}

export function preparingStuckHint(uptimeMs: number): string | undefined {
  if (uptimeMs < PREPARING_STUCK_HINT_MS) return undefined
  return `Host has been preparing for ${Math.round(uptimeMs / 1000)}s. If it is stuck, stop the sandbox and Move again with the same session.`
}
