import { describe, expect, it } from 'vitest'
import {
  archiveNeedsForceLocal,
  detectTarFlavor,
  resetTarExecutableCache,
  resolveTarExecutable,
  tarCreateArgs,
  tarSpawnEnv,
  win32TarCandidates,
} from '../src/web/workspace-snapshot.js'

describe('Windows archive tar selection', () => {
  it('detects drive-letter and colon archive paths without needing TAR_OPTIONS', () => {
    expect(archiveNeedsForceLocal('C:\\Users\\tt\\AppData\\Local\\Temp\\dsh\\workspace.tar.gz', 'linux')).toBe(true)
    expect(archiveNeedsForceLocal('D:/tmp/workspace.tar.gz', 'darwin')).toBe(true)
    expect(archiveNeedsForceLocal('/tmp/dsh-blaxel-x/workspace.tar.gz', 'linux')).toBe(false)
    expect(archiveNeedsForceLocal('/tmp/dsh-blaxel-x/workspace.tar.gz', 'win32')).toBe(true)
  })

  it('classifies GNU vs bsdtar from --version text', () => {
    expect(detectTarFlavor('tar (GNU tar) 1.35\nCopyright (C) 2023')).toBe('gnu')
    expect(detectTarFlavor('bsdtar 3.5.2 - libarchive 3.5.2 zlib/1.2.11')).toBe('bsd')
    expect(detectTarFlavor('tar weird build')).toBe('unknown')
  })

  it('puts --force-local before an absolute colon path only for GNU tar', () => {
    const args = tarCreateArgs('C:\\repo', 'C:\\Temp\\workspace.tar.gz', { platform: 'linux', flavor: 'gnu' })
    expect(args[0]).toBe('--force-local')
    expect(args).toContain('-czvf')
    expect(args).toContain('C:\\Temp\\workspace.tar.gz')
    expect(args.indexOf('--force-local')).toBeLessThan(args.indexOf('C:\\Temp\\workspace.tar.gz'))
  })

  it('never passes --force-local to bsdtar (System32 rejects it)', () => {
    const args = tarCreateArgs('C:\\repo', 'C:\\Temp\\workspace.tar.gz', { platform: 'win32', flavor: 'bsd' })
    expect(args).not.toContain('--force-local')
    expect(args[0]).toBe('-C')
  })

  it('omits --force-local for relative archive names used with spawn cwd', () => {
    expect(tarCreateArgs('C:\\repo', 'workspace.tar.gz', {
      platform: 'win32',
      flavor: 'gnu',
      relativeArchive: true,
    })).toEqual([
      '-C', 'C:\\repo', '-czvf', 'workspace.tar.gz', '--null', '--no-recursion', '-T', '-',
    ])
  })

  it('omits --force-local for ordinary POSIX archive paths on non-Windows', () => {
    expect(tarCreateArgs('/repo', '/tmp/workspace.tar.gz', 'linux')).toEqual([
      '-C', '/repo', '-czvf', '/tmp/workspace.tar.gz', '--null', '--no-recursion', '-T', '-',
    ])
  })

  it('lists Git usr\\bin tar before PATH/System32 candidates on win32', async () => {
    const run = async (file: string, args: string[]) => {
      if (file === 'git' && args[0] === '--exec-path') {
        return { stdout: 'C:\\Program Files\\Git\\mingw64\\libexec\\git-core\n', stderr: '' }
      }
      if (file === 'where.exe' && args[0] === 'git') {
        return { stdout: 'C:\\Program Files\\Git\\cmd\\git.exe\n', stderr: '' }
      }
      if (file === 'where.exe' && args[0] === 'tar') {
        return { stdout: 'C:\\Windows\\System32\\tar.exe\nC:\\Program Files\\Git\\usr\\bin\\tar.exe\n', stderr: '' }
      }
      throw new Error(`unexpected ${file} ${args.join(' ')}`)
    }
    const candidates = await win32TarCandidates(
      { ProgramFiles: 'C:\\Program Files' },
      run as never,
    )
    const normalized = candidates.map(path => path.toLowerCase())
    const gitUsr = normalized.findIndex(path => path.endsWith('\\git\\usr\\bin\\tar.exe'))
    const system32 = normalized.findIndex(path => path.endsWith('\\system32\\tar.exe'))
    expect(gitUsr).toBeGreaterThanOrEqual(0)
    expect(system32).toBeGreaterThan(gitUsr)
    expect(normalized[0]).toBe('c:\\program files\\git\\usr\\bin\\tar.exe')
  })

  it('prepends absolute Git tar dir to PATH so gzip is found without hand edits', () => {
    const env = tarSpawnEnv(
      'C:\\Program Files\\Git\\usr\\bin\\tar.exe',
      { Path: 'C:\\Windows\\System32;C:\\Windows', COPYFILE_DISABLE: '0' },
      'win32',
    )
    expect(env.COPYFILE_DISABLE).toBe('1')
    expect(env.Path?.toLowerCase().startsWith('c:\\program files\\git\\usr\\bin;')).toBe(true)
    expect(env.Path).toContain('C:\\Windows\\System32')
  })

  it('does not duplicate tar dir when it is already on PATH', () => {
    const env = tarSpawnEnv(
      'C:\\Program Files\\Git\\usr\\bin\\tar.exe',
      { Path: 'C:\\Program Files\\Git\\usr\\bin;C:\\Windows\\System32' },
      'win32',
    )
    expect(env.Path).toBe('C:\\Program Files\\Git\\usr\\bin;C:\\Windows\\System32')
  })

  it('prefers a probed GNU tar over System32 bsdtar without requiring PATH edits', async () => {
    resetTarExecutableCache()
    const run = async (file: string, args: string[]) => {
      if (args[0] !== '--version') throw new Error(`unexpected ${file} ${args.join(' ')}`)
      if (/system32\\tar\.exe$/i.test(file)) {
        return { stdout: 'bsdtar 3.5.2 - libarchive 3.5.2\n', stderr: '' }
      }
      if (/git\\usr\\bin\\tar\.exe$/i.test(file)) {
        return { stdout: 'tar (GNU tar) 1.35\n', stderr: '' }
      }
      throw new Error(`unexpected probe ${file}`)
    }
    const resolved = await resolveTarExecutable({
      platform: 'win32',
      candidates: [
        'C:\\Windows\\System32\\tar.exe',
        'C:\\Program Files\\Git\\usr\\bin\\tar.exe',
      ],
      execFile: run as never,
      access: async () => undefined,
    })
    expect(resolved.flavor).toBe('gnu')
    expect(resolved.command.toLowerCase()).toBe('c:\\program files\\git\\usr\\bin\\tar.exe')
  })
})
