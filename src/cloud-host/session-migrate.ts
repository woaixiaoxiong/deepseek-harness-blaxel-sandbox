import { relocateSession } from '../cloud/related-sessions.js'
import type { CloudFrozenTranscript } from './provider.js'

/**
 * M5 foothold: relocate related-session cwds across a host root change.
 * Session ids stay the same. The root transcript is imported as events only
 * (live local header wins), matching 0.1.4 Move back. Paths outside the
 * source root fail closed.
 */
export function migrateFrozenTranscriptRoots(
  frozen: CloudFrozenTranscript,
  fromRoot: string,
  toRoot: string,
): CloudFrozenTranscript {
  if (fromRoot === toRoot || frozen.related.length === 0) return frozen
  return {
    ...frozen,
    related: frozen.related.map(item => relocateSession(item, fromRoot, toRoot)),
  }
}
