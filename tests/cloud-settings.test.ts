import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { BlaxelCloudSettings, memoryDisplayLabel, ttlDisplayLabel } from '../src/client/BlaxelCloudSettings.js'
import { parseCloudSandboxView } from '../src/cloud-guest.js'
import type { RuntimeMode } from '../src/client/api.js'

const mode = (sandbox?: Extract<RuntimeMode, { mode: 'cloud' }>['sandbox']): Extract<RuntimeMode, { mode: 'cloud' }> => ({
  ok: true,
  mode: 'cloud',
  sessionId: 's1',
  localOrigin: 'http://127.0.0.1:3080',
  sandboxName: 'dsh-abc',
  workspace: 'ws',
  running: false,
  held: false,
  ...(sandbox === undefined ? {} : { sandbox }),
})

describe('cloud Settings sandbox view', () => {
  it('accepts a complete view and rejects incomplete snapshots', () => {
    expect(parseCloudSandboxView({
      image: 'sandbox/dsh-guobiao:1',
      memory: 4096,
      region: 'us-pdx-1',
      ttl: '30m',
      keepAlive: false,
    })).toEqual({
      image: 'sandbox/dsh-guobiao:1',
      memory: 4096,
      region: 'us-pdx-1',
      ttl: '30m',
      keepAlive: false,
    })
    expect(parseCloudSandboxView({ image: 'blaxel/ts-app:latest', memory: 0, ttl: '1h', keepAlive: true })).toBeUndefined()
    expect(parseCloudSandboxView({ image: '', memory: 4096, ttl: '1h', keepAlive: true })).toBeUndefined()
  })

  it('labels empty TTL as 1 hour and memory from 512 MB', () => {
    expect(ttlDisplayLabel(undefined)).toBe('1 hour')
    expect(ttlDisplayLabel('')).toBe('1 hour')
    expect(ttlDisplayLabel('1h')).toBe('1 hour')
    expect(ttlDisplayLabel('30m')).toBe('30 minutes')
    expect(memoryDisplayLabel(512)).toBe('512 MB')
    expect(memoryDisplayLabel(4096)).toBe('4 GB')
  })

  it('renders a read-only current sandbox without a Save control', () => {
    const html = renderToStaticMarkup(createElement(BlaxelCloudSettings, {
      mode: mode({
        image: 'sandbox/dsh-guobiao:tag',
        memory: 4096,
        region: 'us-pdx-1',
        ttl: '1h',
        keepAlive: true,
      }),
    }))
    expect(html).toContain('data-blaxel-cloud-settings')
    expect(html).toContain('sandbox/dsh-guobiao:tag')
    expect(html).toContain('us-pdx-1')
    expect(html).toContain('1 hour')
    expect(html).toContain('4 GB')
    expect(html).toContain('On')
    expect(html).toContain('http://127.0.0.1:3080')
    expect(html).toContain('read-only')
    expect(html).not.toContain('Save defaults')
    expect(html).not.toContain('Platform default')
    expect(html).not.toMatch(/<select/)
    expect(html).not.toMatch(/<button/)
  })

  it('tells the user to Move again when this session has no snapshot', () => {
    const html = renderToStaticMarkup(createElement(BlaxelCloudSettings, { mode: mode() }))
    expect(html).toContain('http://127.0.0.1:3080')
    expect(html).toContain('Move again')
    expect(html).not.toContain('Save defaults')
  })
})
