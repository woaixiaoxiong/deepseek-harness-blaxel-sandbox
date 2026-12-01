import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { CloudResultReceiptStore } from '../src/cloud-host/result-receipt.js'

const directories: string[] = []
afterEach(async () => {
  await Promise.all(directories.splice(0).map(path => rm(path, { force: true, recursive: true })))
})

describe('CloudResultReceiptStore', () => {
  it('saves and loads a durable return receipt', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-receipt-'))
    directories.push(directory)
    const store = new CloudResultReceiptStore(directory)
    await expect(store.load('session-a')).resolves.toBeUndefined()
    const receipt = { sandboxName: 'dsh-host-1', result: { importedEvents: 2, repoRoot: '/repo' } }
    await store.save('session-a', receipt)
    await expect(store.load('session-a')).resolves.toEqual(receipt)
    expect(store.pathFor('session-a')).toContain(directory)
    expect(store.pathFor('session-a')).not.toBe(store.pathFor('session-b'))
  })
})
