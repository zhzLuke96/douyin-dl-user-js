export interface PublicationRange {
  from: string
  to: string
}

export function invalidPublicationRange({ from, to }: PublicationRange): boolean {
  return Boolean(from && to && from > to)
}

export function matchesPublicationRange(timestamp: unknown, { from, to }: PublicationRange): boolean {
  if (!from && !to) return true
  if (typeof timestamp !== "string" && typeof timestamp !== "number") return false
  const seconds = Number(timestamp)
  if (!(seconds > 0)) return false
  const date = new Date(seconds * 1000)
  if (!Number.isFinite(date.getTime())) return false
  const day = [String(date.getFullYear()).padStart(4, "0"), String(date.getMonth() + 1).padStart(2, "0"), String(date.getDate()).padStart(2, "0")].join("-")
  return (!from || day >= from) && (!to || day <= to)
}
