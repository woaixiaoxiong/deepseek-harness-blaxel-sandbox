import type { PersistedSandboxBinding } from '../session-runtime/binding-store.js'
import { pathForRoot, relocatePath } from './path-roots.js'

/**
 * Remap local source paths on a persisted session↔host binding when the
 * worktree lives at a new absolute root (another client / moved checkout).
 * Session id, remote host name, and remote workspace roots stay the same.
 */
export function migratePersistedBindingRoots(
  binding: PersistedSandboxBinding,
  nextSourceRoot: string,
): PersistedSandboxBinding {
  const to = pathForRoot(nextSourceRoot)
  if (!to.isAbsolute(nextSourceRoot)) {
    throw new Error('The local project root must be an absolute path')
  }
  const normalizedNext = to.normalize(nextSourceRoot)
  if (binding.sourceRoot === normalizedNext) return binding
  return {
    ...binding,
    sourceRoot: normalizedNext,
    provenance: {
      ...binding.provenance,
      repoRoot: relocatePath(binding.provenance.repoRoot, binding.sourceRoot, normalizedNext),
      cwd: relocatePath(binding.provenance.cwd, binding.sourceRoot, normalizedNext),
    },
  }
}
