import { ImageInstance } from '@blaxel/core'

export interface ImageChoice {
  value: string
  label: string
  detail?: string
  recommendedMemory?: number
  available?: boolean
}

export interface WorkspaceImageSummary {
  metadata?: { name?: string; resourceType?: string }
}

export interface WorkspaceImageTag {
  name?: string
  createdAt?: string
}

export interface WorkspaceImagePage<T> {
  autoPagingToArray(options: { limit: number }): Promise<T[]>
}

/** Blaxel image catalog used by Settings; tests inject a fake. */
export interface WorkspaceImageCatalog {
  list(query?: { limit?: number }): Promise<WorkspaceImagePage<WorkspaceImageSummary>>
  listTags(resourceType: string, imageName: string, query?: { limit?: number }): Promise<WorkspaceImagePage<WorkspaceImageTag>>
}

const PAGE = 100
const MAX_ITEMS = 200

export const sdkWorkspaceImageCatalog: WorkspaceImageCatalog = {
  list: query => ImageInstance.list(query),
  listTags: (resourceType, imageName, query) => ImageInstance.listTags(resourceType, imageName, query),
}

export function imageRepository(ref: string): string {
  const cut = ref.lastIndexOf(':')
  if (cut <= 0) return ref
  const tag = ref.slice(cut + 1)
  if (tag === '' || tag.includes('/')) return ref
  return ref.slice(0, cut)
}

export function taggedImageRef(repository: string, tagName: string): string {
  const trimmed = tagName.trim()
  if (trimmed === '' || trimmed === repository) return repository
  if (trimmed.startsWith(`${repository}:`)) return trimmed
  if (trimmed.includes('/') && trimmed.includes(':')) return trimmed
  return `${repository}:${trimmed}`
}

export function parseSandboxRepository(summary: WorkspaceImageSummary): { resourceType: string; imageName: string; repository: string } | undefined {
  const name = summary.metadata?.name?.trim()
  if (name === undefined || name === '') return undefined
  const resourceType = summary.metadata?.resourceType?.trim()
  if (name.includes('/')) {
    const slash = name.indexOf('/')
    const type = name.slice(0, slash)
    const imageName = name.slice(slash + 1)
    if (imageName === '' || !isSandboxType(type, resourceType)) return undefined
    return { resourceType: resourceType === undefined || resourceType === '' ? type : resourceType, imageName, repository: name }
  }
  if (!isSandboxType(undefined, resourceType) || resourceType === undefined) return undefined
  const prefix = resourceType === 'sandboxes' ? 'sandbox' : resourceType
  return { resourceType, imageName: name, repository: `${prefix}/${name}` }
}

function isSandboxType(nameType: string | undefined, resourceType: string | undefined): boolean {
  const values = [nameType, resourceType]
  return values.some(value => value === 'sandbox' || value === 'sandboxes')
}

/** Prefer `:latest`; otherwise the newest tag by createdAt. */
export function pickWorkspaceImageTag(repository: string, tags: readonly WorkspaceImageTag[]): string | undefined {
  const usable = tags.flatMap(tag => {
    const name = tag.name?.trim()
    if (name === undefined || name === '') return []
    const ref = taggedImageRef(repository, name)
    const suffix = imageRepository(ref) === repository ? ref.slice(repository.length + 1) : name.replace(/^.*:/, '')
    return [{ ref, suffix, createdAt: tag.createdAt }]
  })
  if (usable.length === 0) return undefined
  const latest = usable.find(item => item.suffix === 'latest')
  if (latest !== undefined) return latest.ref
  const dated = usable.filter(item => item.createdAt !== undefined && Number.isFinite(Date.parse(item.createdAt)))
  if (dated.length > 0) {
    dated.sort((a, b) => Date.parse(b.createdAt ?? '') - Date.parse(a.createdAt ?? ''))
    return dated[0]?.ref
  }
  usable.sort((a, b) => a.ref.localeCompare(b.ref))
  return usable[0]?.ref
}

export function mergeSandboxImageChoices(hub: readonly ImageChoice[], workspace: readonly ImageChoice[], defaultsImage: string): ImageChoice[] {
  const images = [...hub]
  const seen = new Set(images.map(item => item.value))
  for (const item of workspace) {
    if (seen.has(item.value)) continue
    images.push(item)
    seen.add(item.value)
  }
  if (seen.has(defaultsImage)) return images
  const related = workspace.find(item => item.value === defaultsImage || imageRepository(item.value) === imageRepository(defaultsImage))
  if (related !== undefined) {
    images.unshift({ value: defaultsImage, label: related.label })
    return images
  }
  images.unshift({ value: defaultsImage, label: `${defaultsImage} (unavailable)`, available: false })
  return images
}

export async function listWorkspaceSandboxImages(catalog: WorkspaceImageCatalog = sdkWorkspaceImageCatalog): Promise<ImageChoice[]> {
  try {
    const listed = await catalog.list({ limit: PAGE })
    const summaries = await listed.autoPagingToArray({ limit: MAX_ITEMS })
    const choices: ImageChoice[] = []
    for (const summary of summaries) {
      const parsed = parseSandboxRepository(summary)
      if (parsed === undefined) continue
      try {
        const tagsPage = await catalog.listTags(parsed.resourceType, parsed.imageName, { limit: PAGE })
        const tags = await tagsPage.autoPagingToArray({ limit: MAX_ITEMS })
        const value = pickWorkspaceImageTag(parsed.repository, tags)
        if (value === undefined) continue
        choices.push({ value, label: parsed.repository })
      } catch {
        continue
      }
    }
    return choices.sort((a, b) => a.label.localeCompare(b.label))
  } catch {
    return []
  }
}
