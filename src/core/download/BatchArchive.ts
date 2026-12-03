import { normalizeFilename } from "../../utils/string"
import { Emitter } from "../Emitter"
import { archiveHistory, type ArchiveDirectory, type ArchiveHistory, type ArchiveMedia } from "./ArchiveHistory"
import { archivePath } from "./ArchivePathTemplate"

export type ArchiveSink = (blob: Blob, filename: string) => Promise<void>

interface WritablePermission {
  queryPermission(options: { mode: "readwrite" }): Promise<PermissionState>
  requestPermission(options: { mode: "readwrite" }): Promise<PermissionState>
}

const DESTINATION_KEY = "default-destination"
const LOCK = "dy-dl-local-archive"
const READ_WRITE = { mode: "readwrite" } as const

export const DIRECTORY_PERMISSION_ERROR = "保存目录没有写入权限，请重新授权或选择目录。"
export class ArchiveSettingsUnavailable extends Error {}

function directoryPicker() {
  const page = typeof unsafeWindow === "undefined" ? window : unsafeWindow
  return (
    page as Window & {
      showDirectoryPicker?: (options: { mode: "readwrite"; startIn?: FileSystemDirectoryHandle }) => Promise<FileSystemDirectoryHandle>
    }
  ).showDirectoryPicker?.bind(page)
}

export function writablePermission(handle: FileSystemHandle): WritablePermission {
  return handle as FileSystemHandle & WritablePermission
}

function errorName(error: unknown): string | undefined {
  return error && typeof error === "object" && "name" in error && typeof error.name === "string" ? error.name : undefined
}

export function archiveWriteError(error: unknown): string {
  switch (errorName(error)) {
    case "NotAllowedError":
    case "SecurityError":
      return DIRECTORY_PERMISSION_ERROR
    case "NotFoundError":
      return "保存目录或文件已无法访问，请重新选择目录后重试。"
    case "QuotaExceededError":
      return "写入失败，磁盘空间或浏览器存储配额不足。"
    default:
      return "本地文件写入或下载记录保存失败，请检查目录后重试。"
  }
}

async function ensureWritable(handle: FileSystemDirectoryHandle) {
  if ((await writablePermission(handle).queryPermission(READ_WRITE)) !== "granted") {
    throw new DOMException(DIRECTORY_PERMISSION_ERROR, "NotAllowedError")
  }
}

async function fingerprint(blob: Blob): Promise<string> {
  const buffer = await crypto.subtle.digest("SHA-256", await blob.arrayBuffer())
  return Array.from(new Uint8Array(buffer), (byte) => byte.toString(16).padStart(2, "0")).join("")
}

async function fileHandle(directory: FileSystemDirectoryHandle, name: string): Promise<FileSystemFileHandle | "directory" | null> {
  try {
    return await directory.getFileHandle(name)
  } catch (error) {
    if (errorName(error) === "NotFoundError") return null
    if (errorName(error) === "TypeMismatchError") return "directory"
    throw error
  }
}

async function matches(handle: FileSystemFileHandle, bytes: number, sha256: string): Promise<boolean> {
  try {
    const file = await handle.getFile()
    return file.size === bytes && (await fingerprint(file)) === sha256
  } catch (error) {
    if (errorName(error) === "NotFoundError") return false
    throw error
  }
}

function withSuffix(filename: string, number: number): string {
  const dot = filename.lastIndexOf(".")
  const suffix = ` (${number})`
  const extension = dot > 0 ? filename.slice(dot) : ""
  const shortExtension = Array.from(extension).reduce((result, char) => {
    return result.length + char.length <= 254 - suffix.length ? result + char : result
  }, "")
  const base = dot > 0 ? filename.slice(0, dot) : filename
  const shortened = normalizeFilename(base, { maxLength: 255 - shortExtension.length - suffix.length })
  return shortened + suffix + shortExtension
}

export async function writeArchiveFile(handle: FileSystemFileHandle, contents: Blob) {
  const stream = await handle.createWritable()
  try {
    await stream.write(contents)
    await stream.close()
  } catch (error) {
    await stream.abort().catch(() => {})
    throw error
  }
}

async function registerDirectory(handle: FileSystemDirectoryHandle, label: string, history: ArchiveHistory): Promise<ArchiveDirectory> {
  const entries = await history.directories()
  let id: string = crypto.randomUUID()
  for (const entry of entries) {
    if (!(await handle.isSameEntry(entry.handle))) continue
    id = entry.id
    break
  }
  const directory = { handle, label, id }
  await history.saveDirectory(directory)
  return directory
}

export class ArchiveBatch {
  private savedThisBatch = new Set<string>()
  private folderBatches = new Map<string, Promise<ArchiveBatch>>()

  constructor(
    readonly directory: ArchiveDirectory,
    readonly force: boolean,
    private readonly history: ArchiveHistory = archiveHistory,
    readonly template = "",
  ) {}

  async forMedia(media: Parameters<typeof archivePath>[1]): Promise<ArchiveBatch> {
    const path = archivePath(this.template, media)
    if (path.length === 0) return this
    const key = path.join("/")
    const previous = this.folderBatches.get(key)
    if (previous) return previous
    const batch = navigator.locks
      .request(LOCK, async () => {
        await ensureWritable(this.directory.handle)
        let handle = this.directory.handle
        for (const name of path) handle = await handle.getDirectoryHandle(name, { create: true })
        const directory = await registerDirectory(handle, [this.directory.label, ...path].join(" / "), this.history)
        return new ArchiveBatch(directory, this.force, this.history)
      })
      .catch((error) => {
        this.folderBatches.delete(key)
        throw error
      })
    this.folderBatches.set(key, batch)
    return batch
  }

  async hasFile(media: ArchiveMedia): Promise<boolean> {
    if (this.force && !this.savedThisBatch.has(this.mediaKey(media))) return false
    const { handle, id: directoryId } = this.directory
    await ensureWritable(handle)
    const records = await this.history.forMedia(media)
    for (const record of records) {
      const file = await fileHandle(handle, record.filename)
      if (!file || file === "directory" || !(await matches(file, record.bytes, record.sha256))) continue
      if (record.directoryId !== directoryId) await this.history.record({ ...record, directoryId })
      return true
    }
    return false
  }

  async save(media: ArchiveMedia, blob: Blob, filename: string): Promise<void> {
    const { handle, id: directoryId } = this.directory
    const requestedName = normalizeFilename(filename)
    // Serialize the name check and publication across script tabs of this origin.
    await navigator.locks.request(LOCK, async () => {
      await ensureWritable(handle)
      const bytes = blob.size
      const sha256 = await fingerprint(blob)
      let name = requestedName
      for (let number = 2; ; number++) {
        const existing = await fileHandle(handle, name)
        if (!existing) {
          const file = await handle.getFileHandle(name, { create: true })
          try {
            await writeArchiveFile(file, blob)
          } catch (error) {
            // create:true can leave an empty entry even if the write was aborted.
            try {
              if ((await file.getFile()).size === 0) await handle.removeEntry(name)
            } catch {}
            throw error
          }
          break
        }
        if (!this.force && existing !== "directory" && (await matches(existing, bytes, sha256))) break
        name = withSuffix(requestedName, number)
      }
      await this.history.record({ ...media, directoryId, filename: name, bytes, sha256, savedAt: Date.now() })
      if (this.force) this.savedThisBatch.add(this.mediaKey(media))
    })
  }

  private mediaKey({ workId, kind, index }: ArchiveMedia): string {
    return `${workId}/${kind}/${index}`
  }
}

export interface ArchiveDestinationSettings {
  enabled: boolean
  template: string
  root?: ArchiveDirectory
}

export class BatchDestination extends Emitter<{ changed: [] }> {
  forceNextBatch = false
  message = ""

  constructor(private readonly history = archiveHistory) {
    super()
  }

  get supported(): boolean {
    return Boolean(directoryPicker() && navigator.locks)
  }

  async read(): Promise<ArchiveDestinationSettings> {
    const saved = await this.history.setting<{ enabled: boolean; template: string; rootId?: string }>(DESTINATION_KEY)
    const rootId = saved?.rootId || (await this.history.setting<string>("root"))
    const root = rootId ? await this.history.directory(rootId) : undefined
    return { enabled: saved?.enabled ?? false, template: saved?.template ?? "", root }
  }

  async chooseRoot(previous?: ArchiveDirectory): Promise<ArchiveDirectory | undefined> {
    const picker = directoryPicker()
    if (!picker || !this.supported) throw new Error("当前浏览器不支持选择本地保存根目录。")
    try {
      const handle = await picker({ mode: "readwrite", startIn: previous?.handle })
      await ensureWritable(handle)
      return await navigator.locks.request(LOCK, () => registerDirectory(handle, handle.name, this.history))
    } catch (error) {
      if (errorName(error) === "AbortError") return
      throw error
    }
  }

  async authorize(root: ArchiveDirectory) {
    if ((await writablePermission(root.handle).requestPermission(READ_WRITE)) !== "granted") return false
    this.message = ""
    this.emit("changed")
    return true
  }

  async save({ enabled, template, root }: ArchiveDestinationSettings) {
    if (enabled && !root) throw new Error("请先选择并授权保存根目录。")
    archivePath(template)
    await this.history.saveSetting(DESTINATION_KEY, { enabled, template: template.trim(), rootId: root?.id })
    this.message = ""
    this.emit("changed")
  }

  async batch(force: boolean): Promise<ArchiveBatch | undefined> {
    const settings = await this.read().catch(() => undefined)
    if (!settings) throw new ArchiveSettingsUnavailable("无法读取本地保存目录设置。")
    const { enabled, template, root } = settings
    if (!enabled) return
    const problem = !this.supported ? "当前浏览器不支持本地保存目录。" : !root ? "无法找到已配置的根目录。" : await ensureWritable(root.handle).then(() => "", archiveWriteError)
    if (problem || !root) {
      this.message = problem + " 请在设置的「本地保存目录」中处理。"
      this.emit("changed")
      throw new Error(this.message)
    }
    this.message = ""
    this.emit("changed")
    return new ArchiveBatch(root, force, this.history, template)
  }
}

export const batchDestination = new BatchDestination()
