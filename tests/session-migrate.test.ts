import { describe, expect, it } from 'vitest'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import { migrateFrozenTranscriptRoots } from '../src/cloud-host/session-migrate.js'
import type { CloudFrozenTranscript } from '../src/cloud-host/provider.js'

function frozen(relatedCwd: string): CloudFrozenTranscript {
  const root = Session.create(SessionId('root'))
  const child = Session.create(SessionId('child'), undefined, {
    ...root.header,
    id: SessionId('child'),
    parentSession: root.id,
    cwd: relatedCwd,
  })
  return {
    session: { meta: { ...root.header, cwd: '/workspace' }, events: [], inheritedEventCount: root.inheritedEventCount },
    related: [{ meta: child.header, events: [], inheritedEventCount: child.inheritedEventCount }],
  }
}

describe('migrateFrozenTranscriptRoots', () => {
  it('relocates related session cwds and keeps session ids', () => {
    const result = migrateFrozenTranscriptRoots(frozen('/workspace/app'), '/workspace', '/local/project')
    expect(result.session.meta.id).toBe('root')
    expect(result.session.meta.cwd).toBe('/workspace')
    expect(result.related[0].meta.id).toBe('child')
    expect(result.related[0].meta.cwd).toBe('/local/project/app')
  })

  it('fails closed when a related cwd escapes the source root', () => {
    expect(() => migrateFrozenTranscriptRoots(frozen('/elsewhere'), '/workspace', '/local/project'))
      .toThrow('outside this project')
  })

  it('is a no-op when roots match', () => {
    const input = frozen('/workspace/app')
    expect(migrateFrozenTranscriptRoots(input, '/workspace', '/workspace')).toBe(input)
  })
})
