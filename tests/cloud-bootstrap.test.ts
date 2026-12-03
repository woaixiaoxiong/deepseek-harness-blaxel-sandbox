import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { SandboxInstance } from '@blaxel/core'
import { CLOUD_ROOT } from '../src/cloud-guest.js'
import { bootCloudHost } from '../src/cloud/bootstrap.js'
import { computeCiStamp, computeRuntimeStamp } from '../src/cloud/runtime-stamp.js'

type Step = { kind: 'write', path: string, content: string } | { kind: 'exec', name: string, command: string }

function fakeSandbox(steps: Step[], installStdout = 'needs_ci'): SandboxInstance {
  const preview = { spec: { url: 'https://dsh-session.preview.example' }, tokens: { create: async () => ({ value: 'browser-token' }) } }
  return {
    previews: { createIfNotExists: async () => preview },
    fs: {
      write: async (path: string, content: string) => { steps.push({ kind: 'write', path, content }) },
      writeBinary: async (path: string) => { steps.push({ kind: 'write', path, content: '<binary>' }) },
    },
    process: {
      exec: async ({ name, command }: { name: string, command: string }) => {
        steps.push({ kind: 'exec', name, command })
        if (name.startsWith('dsh-host-directories-')) return { exitCode: 1 }
        if (name.startsWith('dsh-host-probe-')) return { exitCode: 0, stdout: installStdout }
        return { exitCode: 0, stdout: '' }
      },
    },
  } as unknown as SandboxInstance
}

describe('cloud host bootstrap', () => {
  it('installs the cloud runtime from the committed lockfile before adding the plugin', async () => {
    const steps: Step[] = []
    const seed = { sandboxName: 'sbx', workspace: 'ws', session: { meta: { cwd: '/workspace' } } }
    // Skip packing dist/: the check runs tests before the build.
    await bootCloudHost(fakeSandbox(steps), seed as never, {}, {}, async () => Buffer.from('plugin'))

    const manifest = await readFile(resolve('runtime/package.json'), 'utf8')
    const lockfile = await readFile(resolve('runtime/package-lock.json'), 'utf8')
    const writes = steps.filter(step => step.kind === 'write')
    expect(writes.find(step => step.path === `${CLOUD_ROOT}/runtime/package.json`)?.content).toBe(manifest)
    expect(writes.find(step => step.path === `${CLOUD_ROOT}/runtime/package-lock.json`)?.content).toBe(lockfile)

    const probe = steps.find(step => step.kind === 'exec' && step.name.startsWith('dsh-host-probe-')) as Extract<Step, { kind: 'exec' }>
    const ci = steps.find(step => step.kind === 'exec' && step.name.startsWith('dsh-host-npm-ci-')) as Extract<Step, { kind: 'exec' }>
    const plugin = steps.find(step => step.kind === 'exec' && step.name.startsWith('dsh-host-npm-plugin-')) as Extract<Step, { kind: 'exec' }>
    expect(probe.command).toContain('printf reused')
    expect(probe.command).toContain('printf plugin_only')
    expect(ci.command).toContain(`cd ${CLOUD_ROOT}/runtime`)
    expect(ci.command).toContain('npm ci ')
    expect(ci.command).not.toContain('npm install ')
    expect(plugin.command).toContain(`npm install `)
    expect(plugin.command).toContain(`${CLOUD_ROOT}/plugin.tgz`)
    expect(plugin.command).not.toContain('@deepseek-ai/dsh@')
    expect(steps.findIndex(step => step.kind === 'exec' && step.name.startsWith('dsh-host-npm-ci-')))
      .toBeLessThan(steps.findIndex(step => step.kind === 'exec' && step.name.startsWith('dsh-host-npm-plugin-')))
    for (const path of [`${CLOUD_ROOT}/runtime/package.json`, `${CLOUD_ROOT}/runtime/package-lock.json`]) {
      expect(steps.findIndex(step => step.kind === 'write' && step.path === path))
        .toBeLessThan(steps.findIndex(step => step.kind === 'exec' && step.name.startsWith('dsh-host-probe-')))
    }
    const pluginVersion = (JSON.parse(await readFile(resolve('package.json'), 'utf8')) as { version: string }).version
    expect(ci.command).toContain(computeCiStamp(manifest, lockfile))
    expect(plugin.command).toContain(computeRuntimeStamp(manifest, lockfile, pluginVersion))
  })

  it('honors keepAlive=false so Blaxel can enter standby', async () => {
    const steps: Array<{ kind: string; name?: string; keepAlive?: boolean }> = []
    const preview = { spec: { url: 'https://dsh-session.preview.example' }, tokens: { create: async () => ({ value: 'browser-token' }) } }
    const sandbox = {
      previews: { createIfNotExists: async () => preview },
      fs: {
        write: async () => undefined,
        writeBinary: async () => undefined,
      },
      process: {
        exec: async (input: { name: string; keepAlive?: boolean }) => {
          steps.push({ kind: 'exec', name: input.name, keepAlive: input.keepAlive })
          if (input.name.startsWith('dsh-host-directories-')) return { exitCode: 1 }
          if (input.name.startsWith('dsh-host-probe-')) return { exitCode: 0, stdout: 'needs_ci' }
          return { exitCode: 0, stdout: 'ok' }
        },
      },
    }
    const seed = { sandboxName: 'sbx', workspace: 'ws', session: { meta: { cwd: '/workspace' } } }
    await bootCloudHost(sandbox as never, seed as never, {}, {}, { archive: async () => Buffer.from('plugin'), keepAlive: false })
    const host = steps.find(step => step.name === 'dsh-cloud-host')
    expect(host?.keepAlive).toBe(false)
  })

  it('skips npm ci and plugin install when stamps match (hot reuse)', async () => {
    const steps: Array<{ kind: string; name?: string; command?: string }> = []
    const lines: string[] = []
    const original = process.stderr.write.bind(process.stderr)
    process.stderr.write = ((chunk: string | Uint8Array) => {
      lines.push(String(chunk))
      return true
    }) as typeof process.stderr.write
    const preview = { spec: { url: 'https://dsh-session.preview.example' }, tokens: { create: async () => ({ value: 'browser-token' }) } }
    const sandbox = {
      previews: { createIfNotExists: async () => preview },
      fs: {
        write: async () => undefined,
        writeBinary: async () => undefined,
      },
      process: {
        exec: async (input: { name: string; command?: string }) => {
          steps.push({ kind: 'exec', name: input.name, command: input.command })
          if (input.name.startsWith('dsh-host-directories-')) return { exitCode: 0, stdout: 'seeded' }
          if (input.name.startsWith('dsh-host-probe-')) return { exitCode: 0, stdout: 'reused' }
          return { exitCode: 0, stdout: '' }
        },
      },
    }
    const seed = { sandboxName: 'sbx-hot', workspace: 'ws', session: { meta: { cwd: '/workspace' } } }
    try {
      await bootCloudHost(sandbox as never, seed as never, {}, {}, { archive: async () => Buffer.from('plugin') })
    } finally {
      process.stderr.write = original
    }
    expect(steps.some(step => step.name?.startsWith('dsh-host-npm-ci-'))).toBe(false)
    expect(steps.some(step => step.name?.startsWith('dsh-host-npm-plugin-'))).toBe(false)
    expect(steps.find(step => step.name?.startsWith('dsh-host-probe-'))?.command).toContain('printf reused')
    expect(lines.join('')).toMatch(/npm_ci=\d+ms.*"reused":true/)
    expect(lines.join('')).toMatch(/npm_plugin=0ms.*"skipped":true/)
  })

  it('skips npm ci but installs the plugin when only the ci stamp matches', async () => {
    const steps: Array<{ kind: string; name?: string }> = []
    const lines: string[] = []
    const original = process.stderr.write.bind(process.stderr)
    process.stderr.write = ((chunk: string | Uint8Array) => {
      lines.push(String(chunk))
      return true
    }) as typeof process.stderr.write
    const preview = { spec: { url: 'https://dsh-session.preview.example' }, tokens: { create: async () => ({ value: 'browser-token' }) } }
    const sandbox = {
      previews: { createIfNotExists: async () => preview },
      fs: {
        write: async () => undefined,
        writeBinary: async () => undefined,
      },
      process: {
        exec: async (input: { name: string }) => {
          steps.push({ kind: 'exec', name: input.name })
          if (input.name.startsWith('dsh-host-directories-')) return { exitCode: 0, stdout: 'seeded' }
          if (input.name.startsWith('dsh-host-probe-')) return { exitCode: 0, stdout: 'plugin_only' }
          return { exitCode: 0, stdout: 'plugin_ok' }
        },
      },
    }
    const seed = { sandboxName: 'sbx-half', workspace: 'ws', session: { meta: { cwd: '/workspace' } } }
    try {
      await bootCloudHost(sandbox as never, seed as never, {}, {}, { archive: async () => Buffer.from('plugin') })
    } finally {
      process.stderr.write = original
    }
    expect(steps.some(step => step.name?.startsWith('dsh-host-npm-ci-'))).toBe(false)
    expect(steps.some(step => step.name?.startsWith('dsh-host-npm-plugin-'))).toBe(true)
    expect(lines.join('')).toMatch(/npm_ci=\d+ms.*"mode":"plugin_only".*"reused":true/)
    expect(lines.join('')).toMatch(/npm_plugin=\d+ms.*"mode":"plugin_only"/)
  })

  it('writes sandbox-view.json on every boot including hot reuse', async () => {
    const steps: Step[] = []
    const preview = { spec: { url: 'https://dsh-session.preview.example' }, tokens: { create: async () => ({ value: 'browser-token' }) } }
    const sandbox = {
      previews: { createIfNotExists: async () => preview },
      fs: {
        write: async (path: string, content: string) => { steps.push({ kind: 'write', path, content }) },
        writeBinary: async (path: string) => { steps.push({ kind: 'write', path, content: '<binary>' }) },
      },
      process: {
        exec: async ({ name }: { name: string }) => {
          steps.push({ kind: 'exec', name, command: '' })
          if (name.startsWith('dsh-host-directories-')) return { exitCode: 0, stdout: 'seeded' }
          if (name.startsWith('dsh-host-probe-')) return { exitCode: 0, stdout: 'reused' }
          return { exitCode: 0, stdout: '' }
        },
      },
    }
    const view = { image: 'sandbox/dsh-guobiao:1', memory: 4096, region: 'us-pdx-1', ttl: '30m', keepAlive: false }
    await bootCloudHost(sandbox as never, { sandboxName: 'sbx-view', workspace: 'ws', session: { meta: { cwd: '/workspace' } }, sandbox: view } as never, {}, {}, { archive: async () => Buffer.from('plugin') })
    const written = steps.find(step => step.kind === 'write' && step.path === `${CLOUD_ROOT}/sandbox-view.json`)
    expect(written?.kind === 'write' ? written.content : undefined).toBe(JSON.stringify(view))
    expect(steps.some(step => step.kind === 'write' && step.path === `${CLOUD_ROOT}/seed.json`)).toBe(false)
  })

  it('pins every overridden Cordis package to the version the lockfile resolves', async () => {
    const manifest = JSON.parse(await readFile(resolve('runtime/package.json'), 'utf8')) as { overrides: Record<string, string> }
    const lock = JSON.parse(await readFile(resolve('runtime/package-lock.json'), 'utf8')) as { packages: Record<string, { version?: string }> }
    expect(Object.keys(manifest.overrides)).toContain('@deepseek-ai/cordis-plugin-loader')
    for (const [name, version] of Object.entries(manifest.overrides)) {
      expect(lock.packages[`node_modules/${name}`]?.version).toBe(version)
    }
  })
})
