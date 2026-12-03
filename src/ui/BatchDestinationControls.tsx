import { useEffect, useState } from "preact/hooks"
import { Config } from "../core/Config"
import type { ProfileDownloadManager } from "../handlers/profile/ProfileDownloadManager"
import { createCSS } from "../utils/css-in-js"

const css = createCSS()
const wrap = css({ margin: "8px 0", display: "grid", gap: "6px", minWidth: 0, overflowWrap: "anywhere" })
const buttons = css({ display: "flex", gap: "5px", flexWrap: "wrap" })

export function BatchDestinationControls({ manager, buttonClass }: { manager: ProfileDownloadManager; buttonClass: string }) {
  const [, refresh] = useState(0)
  const [ready, setReady] = useState(false)
  const destination = manager.destination
  useEffect(() => {
    let mounted = true
    void destination.initialize().then(() => {
      if (mounted) setReady(true)
    })
    const update = () => refresh((n) => n + 1)
    const offState = manager.on("stateChanged", update)
    const offConfig = Config.global.events.on("config_change", update)
    return () => {
      mounted = false
      offState()
      offConfig()
    }
  }, [destination, manager])

  const run = async (action: () => void | Promise<void>) => {
    const actionResult = action()
    manager.emit("stateChanged", manager)
    await actionResult
    manager.emit("stateChanged", manager)
  }
  const { selected, root } = destination
  const disabled = !ready || manager.jobRunning || destination.busy
  const downloader = Config.global.features.using_downloader
  const fallback = downloader === "browser" ? "浏览器下载设置" : `${downloader.toUpperCase()} 下载器设置`
  return (
    <div className={wrap}>
      <div aria-live="polite">
        {ready && destination.needsConfirmation ? (
          <>
            本批去向待确认
            {selected && (
              <>
                （上次选择 <strong>{selected.label}</strong>）
              </>
            )}
          </>
        ) : (
          <>
            本批保存到 <strong>{ready ? selected?.label || fallback : "正在读取目录设置…"}</strong>
            {ready && selected && destination.splitByAuthor && " / 作者ID_昵称"}
          </>
        )}
      </div>
      {destination.supported ? (
        <div className={buttons}>
          <button className={buttonClass} disabled={disabled} onClick={() => void run(() => destination.select(false))}>
            选择本批保存目录
          </button>
          {root && (
            <>
              <button className={buttonClass} disabled={disabled} onClick={() => void run(() => destination.select(true))}>
                选择子目录
              </button>
              {selected?.id !== root.id && (
                <button className={buttonClass} disabled={disabled} onClick={() => void run(() => destination.authorize(root))}>
                  使用已记住的根目录
                </button>
              )}
            </>
          )}
          {selected && destination.message && !destination.busy && (
            <button className={buttonClass} disabled={disabled} onClick={() => void run(() => destination.authorize(selected))}>
              重新授权当前目录
            </button>
          )}
        </div>
      ) : (
        <span>此浏览器不支持本地文件夹选择器。</span>
      )}
      {(selected || destination.needsConfirmation) && (
        <div className={buttons}>
          <button className={buttonClass} disabled={disabled} onClick={() => void run(() => destination.useDefault())}>
            使用原下载方式
          </button>
        </div>
      )}
      {root && <span>已记住的根目录 {root.label}</span>}
      {destination.message && <span role="status">{destination.message}</span>}
      {selected && (
        <>
          <label>
            <input
              type="checkbox"
              checked={destination.splitByAuthor}
              disabled={disabled}
              onChange={(event) => {
                destination.setSplitByAuthor(event.currentTarget.checked)
                manager.emit("stateChanged", manager)
              }}
            />
            按作品作者建立子目录
          </label>
          <label>
            <input
              type="checkbox"
              checked={destination.forceNextBatch}
              disabled={disabled}
              onChange={(event) => {
                destination.forceNextBatch = event.currentTarget.checked
                manager.emit("stateChanged", manager)
              }}
            />
            本批重下并另存副本
          </label>
        </>
      )}
    </div>
  )
}
