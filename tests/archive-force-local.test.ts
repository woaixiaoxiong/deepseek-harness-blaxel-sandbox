import { describe, expect, it } from 'vitest'
import { archiveNeedsForceLocal, tarCreateArgs } from '../src/web/workspace-snapshot.js'

describe('Windows archive force-local', () => {
  it('detects drive-letter and colon archive paths without needing TAR_OPTIONS', () => {
    expect(archiveNeedsForceLocal('C:\\Users\\tt\\AppData\\Local\\Temp\\dsh\\workspace.tar.gz', 'linux')).toBe(true)
    expect(archiveNeedsForceLocal('D:/tmp/workspace.tar.gz', 'darwin')).toBe(true)
    expect(archiveNeedsForceLocal('/tmp/dsh-blaxel-x/workspace.tar.gz', 'linux')).toBe(false)
    expect(archiveNeedsForceLocal('/tmp/dsh-blaxel-x/workspace.tar.gz', 'win32')).toBe(true)
  })

  it('puts --force-local before the archive path so GNU tar does not treat C: as a host', () => {
    const args = tarCreateArgs('C:\\repo', 'C:\\Temp\\workspace.tar.gz', 'linux')
    expect(args[0]).toBe('--force-local')
    expect(args).toContain('-czvf')
    expect(args).toContain('C:\\Temp\\workspace.tar.gz')
    expect(args.indexOf('--force-local')).toBeLessThan(args.indexOf('C:\\Temp\\workspace.tar.gz'))
  })

  it('omits --force-local for ordinary POSIX archive paths on non-Windows', () => {
    expect(tarCreateArgs('/repo', '/tmp/workspace.tar.gz', 'linux')).toEqual([
      '-C', '/repo', '-czvf', '/tmp/workspace.tar.gz', '--null', '--no-recursion', '-T', '-',
    ])
  })
})
