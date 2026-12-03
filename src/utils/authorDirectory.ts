import { normalizePathSegment } from "./string"

export function formatAuthorDirectory(id: string | number, nickname: string): string {
  return normalizePathSegment(`${id}_${nickname}`)
}

export function archiveAuthorDirectory(media: {
  authorInfo?: { uid?: string | number; secUid?: string; nickname?: string }
  authorUserId?: string | number
}): { id: string; name: string } | undefined {
  const { authorInfo, authorUserId } = media
  const values = [authorInfo?.uid, authorUserId, authorInfo?.secUid]
  const id = values.find(
    (value) => (typeof value === "string" && value !== "0" && /^[a-z0-9_-]+$/i.test(value)) || (typeof value === "number" && Number.isSafeInteger(value) && value > 0),
  )
  return id === undefined ? undefined : { id: String(id), name: formatAuthorDirectory(id, authorInfo?.nickname || "未命名作者") }
}
