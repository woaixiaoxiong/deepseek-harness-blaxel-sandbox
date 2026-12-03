import { describe, expect, it } from 'vitest'
import {
  imageRepository,
  listWorkspaceSandboxImages,
  mergeSandboxImageChoices,
  parseSandboxRepository,
  pickWorkspaceImageTag,
  taggedImageRef,
  type WorkspaceImageCatalog,
} from '../src/workspace-images.js'

function page<T>(items: T[]): { autoPagingToArray(): Promise<T[]> } {
  return { autoPagingToArray: async () => items }
}

describe('workspace sandbox images', () => {
  it('parses sandbox repositories and skips agent images', () => {
    expect(parseSandboxRepository({ metadata: { name: 'sandbox/dsh-guobiao', resourceType: 'sandbox' } }))
      .toEqual({ resourceType: 'sandbox', imageName: 'dsh-guobiao', repository: 'sandbox/dsh-guobiao' })
    expect(parseSandboxRepository({ metadata: { name: 'agent/hello-agent', resourceType: 'agent' } })).toBeUndefined()
    expect(parseSandboxRepository({ metadata: { name: 'dsh-guobiao', resourceType: 'sandbox' } }))
      .toEqual({ resourceType: 'sandbox', imageName: 'dsh-guobiao', repository: 'sandbox/dsh-guobiao' })
  })

  it('prefers :latest and otherwise uses the newest created tag', () => {
    expect(pickWorkspaceImageTag('sandbox/dsh-guobiao', [
      { name: 'sandbox/dsh-guobiao:old', createdAt: '2026-12-01T00:00:00Z' },
      { name: 'latest', createdAt: '2026-11-01T00:00:00Z' },
    ])).toBe('sandbox/dsh-guobiao:latest')
    expect(pickWorkspaceImageTag('sandbox/dsh-guobiao', [
      { name: 'sandbox/dsh-guobiao:aaaa', createdAt: '2026-12-01T00:00:00Z' },
      { name: 'sandbox/dsh-guobiao:bf6a60b8c36c648af7503-67a11476', createdAt: '2026-12-03T00:00:00Z' },
    ])).toBe('sandbox/dsh-guobiao:bf6a60b8c36c648af7503-67a11476')
    expect(taggedImageRef('sandbox/dsh-guobiao', 'bf6a60b8c36c648af7503-67a11476'))
      .toBe('sandbox/dsh-guobiao:bf6a60b8c36c648af7503-67a11476')
    expect(imageRepository('sandbox/dsh-guobiao:bf6a60b8c36c648af7503-67a11476')).toBe('sandbox/dsh-guobiao')
  })

  it('keeps Hub presets and lists workspace images as selectable', () => {
    const merged = mergeSandboxImageChoices(
      [{ value: 'blaxel/ts-app:latest', label: 'Typescript App' }, { value: 'blaxel/py-app:latest', label: 'Python App' }],
      [{ value: 'sandbox/dsh-guobiao:bf6a60b8c36c648af7503-67a11476', label: 'sandbox/dsh-guobiao' }],
      'sandbox/dsh-guobiao:bf6a60b8c36c648af7503-67a11476',
    )
    expect(merged.map(item => item.value)).toEqual([
      'blaxel/ts-app:latest',
      'blaxel/py-app:latest',
      'sandbox/dsh-guobiao:bf6a60b8c36c648af7503-67a11476',
    ])
    expect(merged.find(item => item.value.includes('dsh-guobiao'))?.available).toBeUndefined()
  })

  it('keeps a saved custom image selectable instead of marking it unavailable', () => {
    const merged = mergeSandboxImageChoices(
      [{ value: 'blaxel/ts-app:latest', label: 'Typescript App' }],
      [{ value: 'sandbox/dsh-guobiao:newer', label: 'sandbox/dsh-guobiao' }],
      'sandbox/dsh-guobiao:older',
    )
    const saved = merged.find(item => item.value === 'sandbox/dsh-guobiao:older')
    expect(saved).toMatchObject({ label: 'sandbox/dsh-guobiao' })
    expect(saved?.available).not.toBe(false)
    expect(merged.some(item => item.value === 'blaxel/ts-app:latest')).toBe(true)
  })

  it('still marks unrelated saved images unavailable', () => {
    const merged = mergeSandboxImageChoices(
      [{ value: 'blaxel/ts-app:latest', label: 'Typescript App' }],
      [],
      'gone/image:1',
    )
    expect(merged[0]).toMatchObject({ value: 'gone/image:1', available: false })
  })

  it('lists tagged workspace sandbox images from the catalog', async () => {
    const catalog: WorkspaceImageCatalog = {
      list: async () => page([
        { metadata: { name: 'sandbox/dsh-guobiao', resourceType: 'sandbox' } },
        { metadata: { name: 'agent/hello-agent', resourceType: 'agent' } },
      ]),
      listTags: async (resourceType, imageName) => {
        expect(resourceType).toBe('sandbox')
        expect(imageName).toBe('dsh-guobiao')
        return page([{ name: 'sandbox/dsh-guobiao:bf6a60b8c36c648af7503-67a11476', createdAt: '2026-12-03T00:00:00Z' }])
      },
    }
    await expect(listWorkspaceSandboxImages(catalog)).resolves.toEqual([
      { value: 'sandbox/dsh-guobiao:bf6a60b8c36c648af7503-67a11476', label: 'sandbox/dsh-guobiao' },
    ])
  })

  it('returns no workspace images when the catalog fails', async () => {
    const catalog: WorkspaceImageCatalog = {
      list: async () => { throw new Error('offline') },
      listTags: async () => page([]),
    }
    await expect(listWorkspaceSandboxImages(catalog)).resolves.toEqual([])
  })
})
