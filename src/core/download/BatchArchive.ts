import { normalizeFilename } from "../../utils/string"
import { archiveHistory, type ArchiveDirectory, type ArchiveHistory, type ArchiveMedia } from "./ArchiveHistory"

export type ArchiveSink = (blob: Blob, filename: string) => Promise<void>

interface WritablePermission {
  queryPermission(options: { mode: "readwrite" }): Promise<PermissionState>
  requestPermission(options: { mode: "readwrite" }): Promise<PermissionState>
}

const DIRECTORY_KEY = "__dy-dl-batch-directory__"
const AUTHOR_DIRECTORY_KEY = "__dy-dl-batch-author-directory__"
const LOCK = "dy-dl-local-archive"
const READ_WRITE = { mode: "readwrite" } as const

export const DIRECTORY_PERMISSION_ERROR = "保存目录没有写入权限，请重新授权或选择目录。"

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

async function registerDirectory(handle: FileSystemDirectoryHandle, label: string, history: ArchiveHistory, rememberRoot = false): Promise<ArchiveDirectory> {
  const entries = await history.directories()
  let id: string = crypto.randomUUID()
  for (const entry of entries) {
    if (!(await handle.isSameEntry(entry.handle))) continue
    id = entry.id
    break
  }
  const directory = { handle, label, id }
  await history.saveDirectory(directory, rememberRoot)
  return directory
}

export class ArchiveBatch {
  private savedThisBatch = new Set<string>()
  private authorBatches = new Map<string, Promise<ArchiveBatch>>()

  constructor(
    readonly directory: ArchiveDirectory,
    readonly force: boolean,
    private readonly history: ArchiveHistory = archiveHistory,
    readonly splitByAuthor = false,
  ) {}

  forAuthor(author: { id: string; name: string }): Promise<ArchiveBatch> {
    const previous = this.authorBatches.get(author.id)
    if (previous) return previous
    const batch = navigator.locks
      .request(LOCK, async () => {
        await ensureWritable(this.directory.handle)
        const key = `author-directory:${this.directory.id}:${author.id}`
        const remembered = await this.history.setting<string>(key)
        const name = remembered || author.name
        const handle = await this.directory.handle.getDirectoryHandle(name, { create: true })
        const directory = await registerDirectory(handle, `${this.directory.label} / ${name}`, this.history)
        if (!remembered) await this.history.saveSetting(key, name)
        return new ArchiveBatch(directory, this.force, this.history)
      })
      .catch((error) => {
        this.authorBatches.delete(author.id)
        throw error
      })
    this.authorBatches.set(author.id, batch)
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

export class BatchDestination {
  root?: ArchiveDirectory
  selected?: ArchiveDirectory
  busy = false
  message = ""
  forceNextBatch = false
  splitByAuthor = false
  private blocked = false
  private readonly ready: Promise<void>

  constructor(private readonly history = archiveHistory) {
    this.ready = this.restore()
  }

  get supported(): boolean {
    return Boolean(directoryPicker() && navigator.locks)
  }

  get needsConfirmation(): boolean {
    return this.blocked
  }

  private async restore() {
    let id: string | null | undefined
    try {
      id = sessionStorage.getItem(DIRECTORY_KEY)
      this.splitByAuthor = sessionStorage.getItem(AUTHOR_DIRECTORY_KEY) === "1"
      if (id) {
        this.selected = await this.history.directory(id)
        if (!this.selected) {
          this.blocked = true
          this.message = "无法恢复上次的保存目录，请重新选择。"
        } else if ((await writablePermission(this.selected.handle).queryPermission(READ_WRITE)) !== "granted") {
          this.blocked = true
          this.message = DIRECTORY_PERMISSION_ERROR
        }
      }
      const rootId = await this.history.setting<string>("root")
      if (rootId) this.root = await this.history.directory(rootId)
    } catch {
      this.blocked = id !== null
      this.message = "无法读取保存目录设置。"
    }
  }

  async initialize(): Promise<void> {
    await this.ready
  }

  private activate(directory: ArchiveDirectory) {
    sessionStorage.setItem(DIRECTORY_KEY, directory.id)
    this.selected = directory
    this.blocked = false
    this.message = ""
  }

  async select(useSubdirectory: boolean) {
    const picker = directoryPicker()
    const root = useSubdirectory ? this.root : undefined
    if (!picker || !this.supported || this.busy || (useSubdirectory && !root)) return
    this.busy = true
    this.blocked = true
    this.message = "等待选择保存目录…"
    try {
      // Invoke from the click handler, before any awaited storage or permission calls.
      const handle = await picker({ mode: "readwrite", startIn: root?.handle })
      const relative = root ? await root.handle.resolve(handle) : []
      if (!relative || (root && relative.length === 0)) {
        this.message = "请选择已记住根目录下的子目录。"
        return
      }
      await ensureWritable(handle)
      const label = root ? [root.handle.name, ...relative].join(" / ") : handle.name
      const directory = await navigator.locks.request(LOCK, () => registerDirectory(handle, label, this.history, !root))
      if (!root) this.root = directory
      this.activate(directory)
    } catch (error) {
      this.message = errorName(error) === "AbortError" ? "已取消选择。请重新选择目录，或明确切换到原下载方式。" : archiveWriteError(error)
    } finally {
      this.busy = false
    }
  }

  async authorize(directory: ArchiveDirectory) {
    if (this.busy) return
    this.busy = true
    this.blocked = true
    this.message = "等待目录授权…"
    try {
      if ((await writablePermission(directory.handle).requestPermission(READ_WRITE)) !== "granted") {
        this.message = DIRECTORY_PERMISSION_ERROR
        return
      }
      this.activate(directory)
    } catch {
      this.message = DIRECTORY_PERMISSION_ERROR
    } finally {
      this.busy = false
    }
  }

  useDefault() {
    if (this.busy) return
    this.message = ""
    try {
      sessionStorage.removeItem(DIRECTORY_KEY)
    } catch {
      this.message = "本页已切换到原下载方式。浏览器无法记住这次选择。"
    }
    this.selected = undefined
    this.blocked = false
    this.forceNextBatch = false
  }

  setSplitByAuthor(enabled: boolean) {
    this.splitByAuthor = enabled
    try {
      sessionStorage.setItem(AUTHOR_DIRECTORY_KEY, enabled ? "1" : "0")
    } catch {}
  }

  async batch(force: boolean): Promise<ArchiveBatch | undefined> {
    await this.ready
    if (this.busy || this.blocked) throw new Error(this.message)
    if (!this.selected) return undefined
    if (!this.supported) throw new Error("当前浏览器无法使用文件夹选择器，请重新选择下载方式。")
    const problem = await ensureWritable(this.selected.handle).then(() => "", archiveWriteError)
    if (problem) {
      this.blocked = true
      this.message = problem
      throw new Error(this.message)
    }
    return new ArchiveBatch(this.selected, force, this.history, this.splitByAuthor)
  }
}
