/**
 * Public Blaxel sandbox active-compute unit from blaxel.ai/pricing (documented 2026-11-30).
 * UI must not invent other dollar amounts; matrix deltas stay in project docs.
 */
export const BLAXEL_ACTIVE_GBS_UNIT_USD = 0.0000115

/** Short cost triad for Settings → Advanced (active GB·s / keepAlive off / short TTL). */
export function billingCostTips(): string {
  return [
    `Compute bills as active GB·seconds (allocated GiB × seconds while the sandbox is active) at the public unit $${String(BLAXEL_ACTIVE_GBS_UNIT_USD)}/GB·s.`,
    'Turn off Keep cloud host active so idle sandboxes can enter standby (storage-only).',
    'Prefer a short Maximum lifetime to free concurrent slots sooner.',
    'Move back or Discard when done — that stops the sandbox.',
    'Cold/hot billing matrices show keepAlive idle time dominates ΔGB·s more than short reconnect walls; see GUIDE Sandbox defaults.',
  ].join(' ')
}

/** Helper under Maximum lifetime — TTL frees slots; it is not a lower rate while keepAlive holds the box. */
export function ttlHelpText(): string {
  return 'TTL is a hard lifetime and concurrent-slot freer, not a daily flat fee. While Keep cloud host active holds the process, shortening TTL does not lower the active GB·s rate — it only caps how long the sandbox can stay open.'
}

/** Checkbox helper for Keep cloud host active. */
export function keepAliveHelpText(): string {
  return 'When on, Blaxel `keepAlive` blocks standby and active GB·seconds keep accruing while the host process runs. Turn off so idle sandboxes can enter standby (storage-only). Does not extend TTL.'
}
