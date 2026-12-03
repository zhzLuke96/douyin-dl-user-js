import { archiveHistory, parseArchiveJSON } from "./ArchiveHistory"
import { writablePermission, writeArchiveFile } from "./BatchArchive"

const BACKUP = "backup"
const BACKUP_LOCK = "dy-dl-local-archive-backup"
const JSON_TYPE = "application/json"

function savePicker() {
  const page = typeof unsafeWindow === "undefined" ? window : unsafeWindow
  return (
    page as Window & {
      showSaveFilePicker?: (options: { suggestedName: string; types: { description: string; accept: Record<string, string[]> }[] }) => Promise<FileSystemFileHandle>
    }
  ).showSaveFilePicker?.bind(page)
}

export function canChooseArchiveBackup() {
  return Boolean(savePicker() && navigator.locks)
}

async function saveBackup(handle: FileSystemFileHandle) {
  const existing = await handle.getFile()
  if (existing.size) {
    try {
      parseArchiveJSON(await existing.text())
    } catch {
      throw new Error("备份文件已有其他内容，请选择新的 JSON 文件。")
    }
  }
  await writeArchiveFile(handle, new Blob([await archiveHistory.exportJSON()], { type: JSON_TYPE }))
}

export async function chooseArchiveBackup(): Promise<string> {
  const picker = savePicker()
  if (!picker || !canChooseArchiveBackup()) throw new Error("当前浏览器不支持选择自动备份文件。")
  const handle = await picker({ suggestedName: "douyin-local-archive.json", types: [{ description: "JSON", accept: { [JSON_TYPE]: [".json"] } }] })
  return navigator.locks.request(BACKUP_LOCK, async () => {
    await saveBackup(handle)
    await archiveHistory.saveSetting(BACKUP, handle)
    return handle.name
  })
}

export async function archiveBackupName(): Promise<string | undefined> {
  return (await archiveHistory.setting<FileSystemFileHandle>(BACKUP))?.name
}

export async function disableArchiveBackup() {
  await navigator.locks.request(BACKUP_LOCK, () => archiveHistory.saveSetting(BACKUP, null))
}

export async function backupArchiveAfterBatch(): Promise<string | undefined> {
  if (!canChooseArchiveBackup()) return
  return navigator.locks
    .request(BACKUP_LOCK, async () => {
      const handle = await archiveHistory.setting<FileSystemFileHandle>(BACKUP)
      if (!handle) return
      if ((await writablePermission(handle).queryPermission({ mode: "readwrite" })) !== "granted") {
        return "自动备份缺少写入权限，请在下载历史中重新选择备份文件。"
      }
      await saveBackup(handle)
      return "本地下载记录已自动备份。"
    })
    .catch(() => "自动备份失败，请在下载历史中检查备份文件。")
}
