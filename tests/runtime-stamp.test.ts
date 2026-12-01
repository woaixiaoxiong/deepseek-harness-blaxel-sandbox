import { describe, expect, it } from 'vitest'
import {
  RUNTIME_CI_STAMP_FILE,
  RUNTIME_STAMP_FILE,
  buildNpmCiCommand,
  buildPluginInstallCommand,
  buildRuntimeProbeCommand,
  computeCiStamp,
  computeRuntimeStamp,
  parseRuntimeInstallMode,
} from '../src/cloud/runtime-stamp.js'

describe('cloud runtime stamps', () => {
  it('keys ci and full stamps on lockfile inputs (and plugin version for full)', () => {
    const ci = computeCiStamp('{"name":"a"}', '{"lockfileVersion":3}')
    const full = computeRuntimeStamp('{"name":"a"}', '{"lockfileVersion":3}', '0.1.4')
    expect(ci).toMatch(/^[a-f0-9]{16}$/)
    expect(full).toMatch(/^[a-f0-9]{16}$/)
    expect(full).not.toBe(ci)
    expect(computeCiStamp('{"name":"a"}', '{"lockfileVersion":3}')).toBe(ci)
    expect(computeRuntimeStamp('{"name":"a"}', '{"lockfileVersion":3}', '0.1.5')).not.toBe(full)
  })

  it('parses probe / install stdout modes', () => {
    expect(parseRuntimeInstallMode('reused')).toBe('reused')
    expect(parseRuntimeInstallMode('plugin_only')).toBe('plugin_only')
    expect(parseRuntimeInstallMode('needs_ci')).toBe('needs_ci')
    expect(parseRuntimeInstallMode('installed')).toBe('needs_ci')
    expect(parseRuntimeInstallMode('')).toBeUndefined()
    expect(parseRuntimeInstallMode(undefined)).toBeUndefined()
  })

  it('builds probe and segmented install scripts around stamp files', () => {
    const options = {
      cloudRoot: '/var/dsh-cloud',
      dshVersion: '0.1.2-rc.1',
      ciStamp: 'aaaaaaaaaaaaaaaa',
      runtimeStamp: 'bbbbbbbbbbbbbbbb',
      npmFlags: '--omit=dev',
      pluginTarball: '/var/dsh-cloud/plugin.tgz',
    }
    const probe = buildRuntimeProbeCommand(options)
    expect(probe).toContain(RUNTIME_STAMP_FILE)
    expect(probe).toContain(RUNTIME_CI_STAMP_FILE)
    expect(probe).toContain('printf reused')
    expect(probe).toContain('printf plugin_only')
    expect(probe).toContain('printf needs_ci')
    expect(probe).toContain('bbbbbbbbbbbbbbbb')

    const ci = buildNpmCiCommand(options)
    expect(ci).toContain('npm ci --omit=dev')
    expect(ci).toContain(RUNTIME_CI_STAMP_FILE)
    expect(ci).not.toContain('npm install')
    expect(ci).toContain('aaaaaaaaaaaaaaaa')

    const plugin = buildPluginInstallCommand(options)
    expect(plugin).toContain('npm install --omit=dev /var/dsh-cloud/plugin.tgz')
    expect(plugin).toContain(RUNTIME_STAMP_FILE)
    expect(plugin).toContain(RUNTIME_CI_STAMP_FILE)
    expect(plugin.indexOf('npm install')).toBeLessThan(plugin.indexOf(RUNTIME_STAMP_FILE))
  })
})
