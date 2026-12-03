import { normalizeFilename } from "../../utils/string"

export interface ArchiveMedia {
  workId: string
  kind: "image" | "video" | "cover"
  index: number
}

export interface ArchiveRecord extends ArchiveMedia {
  directoryId: string
  filename: string
  bytes: number
  sha256: string
  savedAt: number
}

export interface ArchiveDirectory {
  id: string
  label: string
  handle: FileSystemDirectoryHandle
}

const DB_NAME = "dy-dl-local-archive"
const HISTORY = "files"
const DIRECTORIES = "directories"
const SETTINGS = "settings"

function archiveRequest<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

function archiveCommit(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve()
    transaction.onabort = () => reject(transaction.error)
  })
}

function positiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
}

export function validWorkId(id: unknown): id is string {
  return typeof id === "string" && /^\d{1,30}$/.test(id)
}

function parseRecord(value: unknown): ArchiveRecord {
  if (!value || typeof value !== "object") throw new Error("历史文件包含无效记录")
  const { workId, kind, index, directoryId, filename, bytes, sha256, savedAt } = value as Partial<ArchiveRecord>
  if (
    !validWorkId(workId) ||
    (kind !== "image" && kind !== "video" && kind !== "cover") ||
    !positiveInteger(index) ||
    typeof directoryId !== "string" ||
    !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(directoryId) ||
    typeof filename !== "string" ||
    filename.length > 255 ||
    normalizeFilename(filename) !== filename ||
    !positiveInteger(bytes) ||
    typeof sha256 !== "string" ||
    !/^[a-f0-9]{64}$/.test(sha256) ||
    !positiveInteger(savedAt) ||
    savedAt > 8.64e15
  ) {
    throw new Error("历史文件包含无效记录")
  }
  return { workId, kind, index, directoryId, filename, bytes, sha256, savedAt }
}

export function parseArchiveJSON(json: string): ArchiveRecord[] {
  let data
  try {
    data = JSON.parse(json)
  } catch {
    throw new Error("无法读取历史 JSON")
  }
  if (data?.format !== DB_NAME || data.version !== 1 || !Array.isArray(data.files)) {
    throw new Error("历史文件格式或版本不受支持")
  }
  return data.files.map(parseRecord)
}

export class ArchiveHistory {
  private connection?: Promise<IDBDatabase>

  private database(): Promise<IDBDatabase> {
    this.connection ??= new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, 1)
      request.onupgradeneeded = () => {
        const db = request.result
        db.createObjectStore(DIRECTORIES, { keyPath: "id" })
        db.createObjectStore(SETTINGS)
        const files = db.createObjectStore(HISTORY, { keyPath: ["workId", "kind", "index", "directoryId", "filename"] })
        files.createIndex("media", ["workId", "kind", "index"])
      }
      request.onblocked = () => reject(new Error("本地记录存储正在由其他页面使用"))
      request.onerror = () => reject(request.error)
      request.onsuccess = () => {
        const db = request.result
        db.onversionchange = () => {
          db.close()
          this.connection = undefined
        }
        resolve(db)
      }
    }).catch((error) => {
      this.connection = undefined
      throw error
    })
    return this.connection
  }

  async directories(): Promise<ArchiveDirectory[]> {
    const db = await this.database()
    return archiveRequest(db.transaction(DIRECTORIES).objectStore(DIRECTORIES).getAll())
  }

  async directory(id: string): Promise<ArchiveDirectory | undefined> {
    const db = await this.database()
    return archiveRequest(db.transaction(DIRECTORIES).objectStore(DIRECTORIES).get(id))
  }

  async setting<T>(key: string): Promise<T | undefined> {
    const db = await this.database()
    return archiveRequest(db.transaction(SETTINGS).objectStore(SETTINGS).get(key))
  }

  async saveSetting(key: string, value: unknown): Promise<void> {
    const db = await this.database()
    const tx = db.transaction(SETTINGS, "readwrite")
    tx.objectStore(SETTINGS).put(value, key)
    await archiveCommit(tx)
  }

  async saveDirectory(directory: ArchiveDirectory, rememberRoot: boolean): Promise<void> {
    const db = await this.database()
    const tx = db.transaction([DIRECTORIES, SETTINGS], "readwrite")
    tx.objectStore(DIRECTORIES).put(directory)
    if (rememberRoot) tx.objectStore(SETTINGS).put(directory.id, "root")
    await archiveCommit(tx)
  }

  async forMedia({ workId, kind, index }: ArchiveMedia): Promise<ArchiveRecord[]> {
    const db = await this.database()
    return archiveRequest(db.transaction(HISTORY).objectStore(HISTORY).index("media").getAll([workId, kind, index]))
  }

  async record(record: ArchiveRecord): Promise<void> {
    const db = await this.database()
    const tx = db.transaction(HISTORY, "readwrite")
    tx.objectStore(HISTORY).put(record)
    await archiveCommit(tx)
  }

  async count(): Promise<number> {
    const db = await this.database()
    return archiveRequest(db.transaction(HISTORY).objectStore(HISTORY).count())
  }

  async exportJSON(): Promise<string> {
    const db = await this.database()
    const files = await archiveRequest<ArchiveRecord[]>(db.transaction(HISTORY).objectStore(HISTORY).getAll())
    return JSON.stringify({ format: DB_NAME, version: 1, files: files.map(parseRecord) })
  }

  async importJSON(json: string): Promise<number> {
    const files = parseArchiveJSON(json)
    const db = await this.database()
    const tx = db.transaction(HISTORY, "readwrite")
    const store = tx.objectStore(HISTORY)
    for (const file of files) {
      const key = [file.workId, file.kind, file.index, file.directoryId, file.filename]
      const request = store.get(key)
      request.onsuccess = () => {
        if (!request.result || file.savedAt > request.result.savedAt) store.put(file)
      }
    }
    await archiveCommit(tx)
    return files.length
  }
}

export const archiveHistory = new ArchiveHistory()
