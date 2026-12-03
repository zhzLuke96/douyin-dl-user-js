import { useEffect, useState } from "preact/hooks"
import { Config } from "../core/Config"
import type { ArchiveDestinationSettings } from "../core/download/BatchArchive"
import type { ProfileDownloadManager } from "../handlers/profile/ProfileDownloadManager"
import { createCSS } from "../utils/css-in-js"

const css = createCSS()
const wrap = css({ margin: "8px 0", display: "grid", gap: "6px", minWidth: 0, overflowWrap: "anywhere" })

export function BatchDestinationControls({ manager }: { manager: ProfileDownloadManager }) {
  const [config, setConfig] = useState<ArchiveDestinationSettings>()
  const [readError, setReadError] = useState(false)
  const [, refresh] = useState(0)
  const destination = manager.destination
  useEffect(() => {
    let mounted = true
    const load = () =>
      void destination.read().then(
        (saved) => {
          if (mounted) {
            setConfig(saved)
            setReadError(false)
          }
        },
        () => {
          if (mounted) setReadError(true)
        },
      )
    load()
    const update = () => refresh((count) => count + 1)
    const offDestination = destination.on("changed", load)
    const offState = manager.on("stateChanged", update)
    const offConfig = Config.global.events.on("config_change", update)
    return () => {
      mounted = false
      offDestination()
      offState()
      offConfig()
    }
  }, [destination, manager])
  const downloader = Config.global.features.using_downloader
  const fallback = downloader === "browser" ? "浏览器下载设置" : `${downloader.toUpperCase()} 下载器设置`
  const path = config?.enabled ? [config.root?.label || "根目录未授权", config.template].filter(Boolean).join(" / ") : fallback
  return (
    <div className={wrap}>
      <div aria-live="polite">
        本批保存到 <strong>{readError ? "无法读取保存设置" : config ? path : "正在读取…"}</strong>
      </div>
      {destination.message && <span role="status">{destination.message}</span>}
      {config?.enabled && (
        <label>
          <input
            type="checkbox"
            checked={destination.forceNextBatch}
            disabled={manager.jobRunning}
            onChange={(event) => {
              destination.forceNextBatch = event.currentTarget.checked
              manager.emit("stateChanged", manager)
            }}
          />
          本批重下并另存副本
        </label>
      )}
    </div>
  )
}
