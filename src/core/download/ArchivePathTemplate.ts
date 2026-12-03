import { archiveAuthorDirectory } from "../../utils/authorDirectory"
import { formatDate } from "../../utils/format"
import { normalizePathSegment } from "../../utils/string"

export const ARCHIVE_PATH_FIELDS = ["user_dir", "uid", "nickname", "aweme_id", "short_id", "desc", "create_date_YYYYMMDD"] as const
export class ArchivePathError extends Error {}
type Field = (typeof ARCHIVE_PATH_FIELDS)[number]

const VARIABLE = /\$\{([a-zA-Z0-9_]+)\}/g
const EXAMPLE = {
  awemeId: "123",
  desc: "作品示例",
  createTime: new Date(2026, 0, 1).getTime() / 1000,
  authorInfo: { uid: "100", nickname: "示例作者" },
}
type PathMedia = Parameters<typeof archiveAuthorDirectory>[0] & { awemeId?: string; desc?: string; createTime?: number }

export function archivePath(template: string, media: PathMedia = EXAMPLE): string[] {
  const path = template.trim()
  if (!path) return []
  if (/^(?:[\\/]|[a-z]:)/i.test(path)) throw new ArchivePathError("请填写相对于根目录的路径。")
  const author = archiveAuthorDirectory(media)
  const workId = media.awemeId
  const date = media.createTime ? new Date(media.createTime * 1000) : undefined
  const values: Record<Field, string | undefined> = {
    user_dir: author?.name,
    uid: author?.id,
    nickname: media.authorInfo?.nickname,
    aweme_id: workId,
    short_id: workId && /^\d+$/.test(workId) ? BigInt(workId).toString(36) : undefined,
    desc: media.desc || "无描述",
    create_date_YYYYMMDD: date && Number.isFinite(date.getTime()) ? formatDate(date, "YYYYMMDD") : undefined,
  }
  return path.split(/[\\/]/).map((part) => {
    const text = part.trim()
    if (!text || text === "." || text === "..") throw new ArchivePathError("目录层级不能为空，也不能是 . 或 ..。")
    if (text.replace(VARIABLE, "").includes("${")) throw new ArchivePathError("目录变量应使用 ${变量名} 的写法。")
    const result = text.replace(VARIABLE, (_, field: string) => {
      if (!(ARCHIVE_PATH_FIELDS as readonly string[]).includes(field)) throw new ArchivePathError("目录模板包含不支持的变量。")
      const value = values[field as Field]
      if (!value) throw new ArchivePathError(`作品缺少目录模板所需的字段 ${field}。`)
      return value
    })
    return normalizePathSegment(result)
  })
}
