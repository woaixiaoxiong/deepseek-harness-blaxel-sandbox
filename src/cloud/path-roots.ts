import { posix, win32, type PlatformPath } from 'node:path'

/**
 * Path semantics follow how the root is spelled, not `process.platform`.
 * Remote workspace roots stay POSIX (`/workspace`); Windows local worktrees
 * keep drive-letter / backslash form so Move back does not invent `C:\…`
 * from a POSIX destination, and escape checks see `..\` as well as `../`.
 */
export function pathForRoot(root: string): PlatformPath {
  if (/^[A-Za-z]:[\\/]/.test(root) || root.includes('\\')) return win32
  return posix
}

/** Relocate an absolute path across a root change. Escapes fail closed. */
export function relocatePath(path: string, sourceRoot: string, destinationRoot: string): string {
  const from = pathForRoot(sourceRoot)
  const to = pathForRoot(destinationRoot)
  if (!from.isAbsolute(sourceRoot) || !to.isAbsolute(destinationRoot)) {
    throw new Error('A child session uses files outside this project; move it separately before handing off this conversation')
  }
  if (!from.isAbsolute(path)) {
    throw new Error('A child session uses files outside this project; move it separately before handing off this conversation')
  }
  const suffix = from.relative(from.normalize(sourceRoot), from.normalize(path))
  if (suffix === '..' || suffix.startsWith(`..${from.sep}`) || from.isAbsolute(suffix)) {
    throw new Error('A child session uses files outside this project; move it separately before handing off this conversation')
  }
  const parts = suffix === '' ? [] : suffix.split(from.sep).filter(part => part.length > 0 && part !== '.')
  if (parts.some(part => part === '..')) {
    throw new Error('A child session uses files outside this project; move it separately before handing off this conversation')
  }
  return parts.length === 0 ? to.normalize(destinationRoot) : to.normalize(to.join(destinationRoot, ...parts))
}
