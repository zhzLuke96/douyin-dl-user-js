import { Emitter } from "../../core/Emitter"
import { ArchiveSettingsUnavailable, archiveWriteError, batchDestination, type ArchiveBatch } from "../../core/download/BatchArchive"
import { ArchivePathError } from "../../core/download/ArchivePathTemplate"
import { backupArchiveAfterBatch } from "../../core/download/ArchiveBackup"
import { ProfileDownloadState, type ProfileState } from "../../core/download/ProfileDownloadState"
import { throttle } from "../../utils/performance"
import type { MediaHandler } from "../MediaHandler"
import type { ProfileDataService } from "./ProfileDataService"
import { invalidPublicationRange, matchesPublicationRange, type PublicationRange } from "./PublicationRange"

/** 事件定义（供外部订阅） */
interface Events extends Record<string, any[]> {
  stateChanged: [ProfileDownloadManager]
  countsUpdated: [ReturnType<ProfileDownloadManager["getCounts"]>]
  jobStarted: []
  jobPaused: []
  jobResumed: []
  jobEnded: []
  jobCompleted: []
  jobLog: [JobLogEntry[]]
}

export type DownloadType = "content" | "cover"
export type JobLogStatus = "info" | "running" | "success" | "failed"
export type JobItemStatus = "pending" | "running" | "success" | "failed"

export interface JobLogEntry {
  time: number
  type: DownloadType
  status: JobLogStatus
  message: string
}

export interface FeedCardStatus {
  selected: boolean
  contentDownloaded: boolean
  coverDownloaded: boolean
  failed: boolean
  coverFailed: boolean
  running: boolean
  runningType: DownloadType | null
}

interface FailedItem {
  count: number
  reason: string
  message: string
  updatedAt: number
  desc: string
}

export class ProfileDownloadManager extends Emitter<Events> {
  readonly destination = batchDestination
  private pausedArchive?: ArchiveBatch
  mediaHandler: MediaHandler
  dataService: ProfileDataService
  jobState: ReturnType<(typeof ProfileDownloadState)["create_default"]> | null = null
  jobRunning = false
  jobStopRequested = false
  jobEndRequested = false
  jobLog: JobLogEntry[] = []
  currentDownloadType: DownloadType = "content"
  /** 本次任务并发数，不写入全局配置 */
  private _concurrency = 1
  /** 本次任务的方块状态，不持久化 */
  private _itemStatus: Record<string, JobItemStatus> = {}
  /** 选中的媒体 */
  selectedIds = new Set<string>()
  private publicationRange: PublicationRange = { from: "", to: "" }
  private collect_timer: ReturnType<typeof setInterval> | null = null
  private _loadPromise: Promise<ProfileState | null> | null = null
  private _loadProfileKey = ""
  private _saveQueue: Promise<void> = Promise.resolve()
  private _storageInit = ProfileDownloadState.migrateLegacyStorage().then(() => ProfileDownloadState.pruneOldStates())

  constructor({ mediaHandler, dataService }: { mediaHandler: MediaHandler; dataService: ProfileDataService }) {
    super()
    this.mediaHandler = mediaHandler
    this.dataService = dataService
    const collect = throttle(this.collect.bind(this), 1000)
    this.collect_timer = setInterval(collect, 5 * 1000)
    window.addEventListener("wheel", collect, { passive: false })
  }

  async collect() {
    if (!this.dataService.isProfilePage()) return
    await this._ensureJobState()
    if (!this.jobState) return
    const prev = this.jobState.knownIds.length || 0
    const mediaList = this.dataService.collectCurrentFeedMedia()
    this.mergeMediaIntoState(mediaList)
    const changed = this.jobState.knownIds.length - prev
    if (changed) {
      this.emit("stateChanged", this)
      this.emit("countsUpdated", this.getCounts())
    }
  }

  // 确保 jobState 与当前页面 profile 匹配
  private async _ensureJobState(profile?: any): Promise<ProfileState | null> {
    const context = profile || this.dataService.getProfileContext()
    if (!context) {
      if (!this.jobRunning) {
        this.jobState = null
        this._clearSessionState()
      }
      return null
    }
    const needLoad = !this.jobState || (!this.jobRunning && this.jobState.profileKey !== context.profileKey)
    if (!needLoad) return this.jobState
    if (this._loadProfileKey === context.profileKey && this._loadPromise) {
      return this._loadPromise
    }
    this._clearSessionState()
    this.jobState = null
    const loadProfileKey = context.profileKey
    this._loadProfileKey = loadProfileKey
    const load = this._storageInit
      .then(() => ProfileDownloadState.load(loadProfileKey, context))
      .then((state) => {
        if (this._loadProfileKey === loadProfileKey) this.jobState = state
        return state
      })
      .catch((error) => {
        console.error("[dy-dl]加载作者下载状态失败", error)
        if (this._loadProfileKey === loadProfileKey) this.jobState = ProfileDownloadState.create_default(context)
        return this.jobState
      })
      .finally(() => {
        if (this._loadProfileKey === loadProfileKey) {
          this._loadPromise = null
          this._loadProfileKey = ""
        }
        this.emit("stateChanged", this)
      })
    this._loadPromise = load
    return load
  }

  /** 页面跳转后同步当前会话状态 */
  async syncPageState() {
    await this._ensureJobState()
    this.emit("stateChanged", this)
  }

  private _clearSessionState() {
    this.pausedArchive = undefined
    this.jobLog = []
    this.selectedIds.clear()
    this.publicationRange = { from: "", to: "" }
    this._itemStatus = {}
    this.currentDownloadType = "content"
    this._concurrency = 1
  }

  private _saveJobState(): Promise<ProfileState | null> {
    if (!this.jobState?.profileKey) return Promise.resolve(this.jobState)
    const profileKey = this.jobState.profileKey
    const run = this._saveQueue.then(async () => {
      await this._storageInit
      const state = this.jobState
      if (!state?.profileKey || state.profileKey !== profileKey) return state
      return ProfileDownloadState.save(profileKey, state)
    })
    this._saveQueue = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  private _push_log(status: JobLogStatus, message: string) {
    this.jobLog.push({
      time: Date.now(),
      type: this.currentDownloadType,
      status,
      message,
    })
    if (this.jobLog.length > 200) this.jobLog.splice(0, this.jobLog.length - 200)
    this.emit("jobLog", this.jobLog.slice())
  }

  mergeMediaIntoState(mediaList: any[]) {
    if (!this.jobState) return
    const knownIds = new Set(this.jobState.knownIds || [])
    mediaList.forEach((media) => {
      if (media?.awemeId) knownIds.add(media.awemeId)
    })
    this.jobState.knownIds = Array.from(knownIds)
  }

  markDownloaded(media: any, downloadType: DownloadType = "content") {
    if (!this.jobState || !media?.awemeId) return
    if (downloadType === "cover") {
      const downloadedIds = new Set(this.jobState.coverDownloadedIds || [])
      downloadedIds.add(media.awemeId)
      this.jobState.coverDownloadedIds = Array.from(downloadedIds)
      if (this.jobState.coverFailedItems?.[media.awemeId]) delete this.jobState.coverFailedItems[media.awemeId]
    } else {
      const downloadedIds = new Set(this.jobState.downloadedIds || [])
      downloadedIds.add(media.awemeId)
      this.jobState.downloadedIds = Array.from(downloadedIds)
      if (this.jobState.failedItems?.[media.awemeId]) delete this.jobState.failedItems[media.awemeId]
    }
  }

  markFailed(media: any, reason = "unknown", downloadType: DownloadType = "content", message = reason) {
    if (!this.jobState || !media?.awemeId) return
    if (downloadType === "cover") {
      const prev: Partial<FailedItem> = this.jobState.coverFailedItems?.[media.awemeId] || {}
      this.jobState.coverFailedItems = this.jobState.coverFailedItems || {}
      this.jobState.coverFailedItems[media.awemeId] = {
        count: Number(prev.count || 0) + 1,
        reason,
        message: message || reason,
        updatedAt: Date.now(),
        desc: media.desc || prev.desc || "",
      }
    } else {
      const prev: Partial<FailedItem> = this.jobState.failedItems?.[media.awemeId] || {}
      this.jobState.failedItems = this.jobState.failedItems || {}
      this.jobState.failedItems[media.awemeId] = {
        count: Number(prev.count || 0) + 1,
        reason,
        message: message || reason,
        updatedAt: Date.now(),
        desc: media.desc || prev.desc || "",
      }
    }
  }

  setPublicationRange(range: PublicationRange) {
    if (this.jobRunning) return
    this.publicationRange = range
    if (!invalidPublicationRange(range)) {
      for (const id of this.selectedIds) {
        if (!this._matchesPublication(id)) this.selectedIds.delete(id)
      }
    }
    this.emit("stateChanged", this)
    this.emit("countsUpdated", this.getCounts())
  }

  private _matchesPublication(id: string): boolean {
    return matchesPublicationRange(this.dataService.feedMediaCache.get(id)?.createTime, this.publicationRange)
  }

  markSelect(awemeId: string, selected: boolean) {
    if (selected && !this._matchesPublication(awemeId)) return
    const changed = selected ? !this.selectedIds.has(awemeId) : this.selectedIds.has(awemeId)
    if (selected) this.selectedIds.add(awemeId)
    else this.selectedIds.delete(awemeId)
    if (changed) {
      this.emit("stateChanged", this)
      this.emit("countsUpdated", this.getCounts())
    }
  }

  markSelectMany(ids: string[], selected: boolean) {
    let changed = false
    for (const awemeId of ids) {
      const has = this.selectedIds.has(awemeId)
      if (selected && !has && this._matchesPublication(awemeId)) {
        this.selectedIds.add(awemeId)
        changed = true
      } else if (!selected && has) {
        this.selectedIds.delete(awemeId)
        changed = true
      }
    }
    if (changed) {
      this.emit("stateChanged", this)
      this.emit("countsUpdated", this.getCounts())
    }
  }

  markSelectAll(selected: boolean) {
    if (!selected) this.selectedIds.clear()
    else
      this.jobState?.knownIds?.forEach((id) => {
        if (this._matchesPublication(id)) this.selectedIds.add(id)
      })
    this.emit("stateChanged", this)
    this.emit("countsUpdated", this.getCounts())
  }

  isSelectAll(): boolean {
    const known = this.jobState?.knownIds
    if (!known) return false
    const eligible = this.publicationRange.from || this.publicationRange.to ? known.filter((id) => this._matchesPublication(id)) : known
    return eligible.length > 0 && eligible.every((id) => this.selectedIds.has(id))
  }

  _isFeedSelected(awemeId: string): boolean {
    return this.selectedIds.has(awemeId)
  }

  getFeedCardStatus(awemeId: string): FeedCardStatus {
    const running = this._itemStatus[awemeId] === "running"
    return {
      selected: this.selectedIds.has(awemeId),
      contentDownloaded: this.jobState?.downloadedIds?.includes(awemeId) || false,
      coverDownloaded: this.jobState?.coverDownloadedIds?.includes(awemeId) || false,
      failed: Boolean(this.jobState?.failedItems?.[awemeId]),
      coverFailed: Boolean(this.jobState?.coverFailedItems?.[awemeId]),
      running,
      runningType: running ? this.currentDownloadType : null,
    }
  }

  getCounts() {
    return {
      known: this.jobState?.knownIds?.length || 0,
      downloaded: this.jobState?.downloadedIds?.length || 0,
      failed: Object.keys(this.jobState?.failedItems || {}).length,
      coverDownloaded: this.jobState?.coverDownloadedIds?.length || 0,
      coverFailed: Object.keys(this.jobState?.coverFailedItems || {}).length,
      selected: this.selectedIds.size,
      is_selected_all: this.isSelectAll(),
    }
  }

  private _normalizeConcurrency(value: unknown): number {
    const raw = Number(value)
    const next = Number.isFinite(raw) ? Math.floor(raw) : 1
    return Math.min(Math.max(next, 1), 5)
  }

  private _deriveItemStatuses(): Record<string, JobItemStatus> {
    const statuses: Record<string, JobItemStatus> = {}
    if (!this.jobState) return statuses
    const isCover = this.currentDownloadType === "cover"
    const downloadedSet = new Set(isCover ? this.jobState.coverDownloadedIds || [] : this.jobState.downloadedIds || [])
    const failedItems = isCover ? this.jobState.coverFailedItems || {} : this.jobState.failedItems || {}
    const failedSet = new Set(Object.keys(failedItems))
    this.selectedIds.forEach((id) => {
      if (failedSet.has(id)) statuses[id] = "failed"
      else if (downloadedSet.has(id)) statuses[id] = "success"
      else statuses[id] = "pending"
    })
    return statuses
  }

  getSnapshot(profileNameFallback = "当前作者主页") {
    if (!this.jobState) void this._ensureJobState()
    const isProfilePage = this.dataService.isProfilePage()
    const profile = !this.jobRunning && isProfilePage ? this.dataService.getProfileContext() : null
    const profileName = this.jobState?.profileName || profile?.profileName || profileNameFallback
    const statusLabel = this.jobRunning
      ? this.jobStopRequested
        ? this.jobEndRequested
          ? "结束中..."
          : "暂停中..."
        : "进行中"
      : this.jobState?.status === "completed"
        ? "已完成"
        : this.jobState?.status === "paused"
          ? "已暂停"
          : this.jobState?.status === "idle"
            ? "已结束"
            : "待开始"
    const counts = this.getCounts()
    const itemStatuses = Object.keys(this._itemStatus).length > 0 ? this._itemStatus : this._deriveItemStatuses()
    return {
      jobRunning: this.jobRunning,
      jobStopRequested: this.jobStopRequested,
      jobStatus: this.jobState?.status || "idle",
      profileName,
      statusLabel,
      counts,
      publicationRange: { ...this.publicationRange },
      jobLog: this.jobLog.slice(),
      downloadType: this.currentDownloadType,
      concurrency: this._concurrency,
      itemStatuses: { ...itemStatuses },
    }
  }

  // 重置状态
  async resetState(): Promise<boolean> {
    const profile = this.dataService.getProfileContext()
    if (!profile) return false
    if (this.jobRunning) await this.endJob()
    await this._storageInit
    await this._saveQueue
    this.jobLog = []
    await ProfileDownloadState.reset(profile.profileKey)
    this.currentDownloadType = "content"
    this._concurrency = 1
    this._itemStatus = {}
    this.jobState = ProfileDownloadState.create_default(profile)
    this.publicationRange = { from: "", to: "" }
    this._loadPromise = null
    this._loadProfileKey = ""
    await this.collect()
    this.emit("stateChanged", this)
    return true
  }

  // 暂停当前下载，循环会在当前项结束后停止
  async pauseJob() {
    if (!this.jobRunning || this.jobStopRequested) return
    this.jobStopRequested = true
    if (this.jobState?.profileKey) {
      this.jobState.status = "paused"
      await this._saveJobState()
    }
    this._push_log("info", "已暂停")
    this.emit("jobPaused")
    this.emit("stateChanged", this)
  }

  // 继续上次暂停的下载
  resumeJob() {
    if (this.jobRunning) return
    if (this.jobState?.status !== "paused") return
    return this.startJob(this.currentDownloadType, this._concurrency, true)
  }

  // 结束当前下载阶段，回到选择阶段
  async endJob() {
    this.pausedArchive = undefined
    if (this.jobRunning) this.jobStopRequested = true
    this.jobEndRequested = true
    if (this.jobState?.profileKey) {
      this.jobState.status = "idle"
      await this._saveJobState()
    }
    this._push_log("info", "已结束")
    this.emit("jobEnded")
    this.emit("stateChanged", this)
  }

  // 启动下载循环（由外部调用，这里只做前置准备）
  async startJob(downloadType: DownloadType = this.currentDownloadType, concurrency = 1, resume = false) {
    if (!this.dataService.isProfilePage()) throw new Error("请在作者主页中使用全量下载。")
    await this._ensureJobState()
    if (this.jobRunning) return
    if (invalidPublicationRange(this.publicationRange)) throw new Error("开始日期不能晚于结束日期。")
    if (this.mediaHandler.downloading) throw new Error("当前已有下载任务在进行中。")
    const releaseLock = this.mediaHandler._flag_start_download()
    const resuming = resume && this.jobState?.status === "paused" && downloadType === this.currentDownloadType
    if (!resuming) this.jobLog = []
    this.currentDownloadType = downloadType
    this._concurrency = this._normalizeConcurrency(concurrency)
    this.jobRunning = true
    this.jobStopRequested = false
    this.jobEndRequested = false
    this.emit("stateChanged", this)
    try {
      const destination = await this.destination.batch(this.destination.forceNextBatch).catch((error) => {
        if (!(error instanceof ArchiveSettingsUnavailable)) throw error
        return confirm(error.message + "是否仅对本批使用原下载方式？") ? undefined : false
      })
      if (destination === false) return
      const sameDestination = destination && destination.directory.id === this.pausedArchive?.directory.id && destination.template === this.pausedArchive.template
      const archive = resuming && sameDestination ? this.pausedArchive : destination
      this.pausedArchive = archive
      this.destination.forceNextBatch = false
      this.emit("jobStarted")
      this._push_log("info", resuming ? "继续下载" : "开始下载")
      if (resuming) this.emit("jobResumed")
      try {
        await this._runDownloadLoop(archive)
      } finally {
        if (archive) {
          const message = await backupArchiveAfterBatch()
          if (message) this._push_log("info", message)
        }
      }
    } finally {
      if (this.jobState?.status !== "paused") this.pausedArchive = undefined
      this.jobRunning = false
      this.jobStopRequested = false
      this.jobEndRequested = false
      releaseLock()
      this.emit("stateChanged", this)
    }
  }

  private async _runDownloadLoop(archive?: ArchiveBatch) {
    const profile = this.dataService.getProfileContext()
    if (!profile) throw new Error("无法获取作者信息。")
    await this._ensureJobState(profile)
    if (!this.jobState) return
    this.jobState.status = "running"
    this.jobState.lastRunAt = Date.now()
    this.jobState.completedAt = 0
    await this._saveJobState()
    this.emit("stateChanged", this)

    // 本地批次按目标目录核验逐文件记录，原下载方式仍使用作者任务状态。
    const downloadType = this.currentDownloadType
    const downloadedIds = downloadType === "cover" ? this.jobState.coverDownloadedIds || [] : this.jobState.downloadedIds || []
    const failedItems = downloadType === "cover" ? this.jobState.coverFailedItems || {} : this.jobState.failedItems || {}
    const downloadedSet = new Set(downloadedIds)
    const failedSet = new Set(Object.keys(failedItems))
    const selectedIdsArray = [...this.selectedIds].filter((id) => this._matchesPublication(id))
    const pendingIds = archive ? selectedIdsArray : selectedIdsArray.filter((id) => !downloadedSet.has(id) || failedSet.has(id))
    this._itemStatus = archive ? Object.fromEntries(pendingIds.map((id) => [id, "pending"])) : this._deriveItemStatuses()
    this.emit("stateChanged", this)

    if (pendingIds.length === 0) {
      this.jobState.status = this.jobEndRequested ? "idle" : "completed"
      if (this.jobState.status === "completed") this.jobState.completedAt = Date.now()
      await this._saveJobState()
      if (this.jobState.status === "completed") {
        this._push_log("info", "没有待下载项，任务完成")
        this.emit("jobCompleted")
      }
      this.emit("stateChanged", this)
      return
    }

    // 按本次任务并发数下载选中的作品
    const concurrency = this._concurrency
    this._push_log("info", `并发数：${concurrency}`)
    await this._runConcurrentWorkers(pendingIds, downloadType, concurrency, archive)
    if (!this.jobState) return
    if (this.jobStopRequested) {
      this.jobState.status = this.jobEndRequested ? "idle" : "paused"
      await this._saveJobState()
      this.emit("stateChanged", this)
      return
    }
    // 任务完成
    this.jobState.status = this.jobEndRequested ? "idle" : "completed"
    if (this.jobState.status === "completed") this.jobState.completedAt = Date.now()
    await this._saveJobState()
    if (this.jobState.status === "completed") {
      this._push_log("info", pendingIds.some((id) => this._itemStatus[id] === "failed") ? "批次结束，仍有失败项，可重新选择后重试。" : "下载完成")
      this.emit("jobCompleted")
    }
    this.emit("stateChanged", this)
  }

  private async _downloadOne(awemeId: string, downloadType: DownloadType, archive?: ArchiveBatch): Promise<void> {
    if (this.jobStopRequested) return
    const media = this.dataService.feedMediaCache.get(awemeId)
    if (!media) {
      const fakeMedia = { awemeId, desc: "未缓存" }
      this._itemStatus[awemeId] = "failed"
      this._push_log("failed", "缓存中未找到作品，已标记失败")
      this.markFailed(fakeMedia, "cache_miss", downloadType, "缓存中未找到作品")
      await this._saveJobState()
      this.emit("stateChanged", this)
      this.emit("countsUpdated", this.getCounts())
      return
    }
    this._itemStatus[awemeId] = "running"
    this.emit("stateChanged", this)
    this._push_log("running", "开始下载")
    const result = await this._downloadMedia(media, downloadType, archive)
    const reason = result?.reason || (downloadType === "cover" ? "cover_download_failed" : "download_failed")
    const errorMessage = result?.message || reason
    if (result?.ok) {
      this._itemStatus[awemeId] = "success"
      this.markDownloaded(media, downloadType)
      this._push_log("success", "下载成功")
    } else {
      this._itemStatus[awemeId] = "failed"
      this.markFailed(media, reason, downloadType, errorMessage)
      this._push_log("failed", "下载失败：" + errorMessage)
    }
    await this._saveJobState()
    this.emit("stateChanged", this)
    this.emit("countsUpdated", this.getCounts())
    // 每项下载后稍作延迟，降低并发请求过快风险
    await new Promise((r) => setTimeout(r, 500))
  }

  private async _downloadMedia(media: any, downloadType: DownloadType, archive?: ArchiveBatch) {
    if (archive) {
      try {
        archive = await archive.forMedia(media)
      } catch (error) {
        const message = error instanceof ArchivePathError ? error.message : "无法打开或建立保存子目录。" + archiveWriteError(error)
        return { ok: false, reason: "download_failed", message }
      }
    }
    return downloadType === "cover"
      ? this.mediaHandler._download_cover_logic(media, { alertOnFail: false, archive })
      : this.mediaHandler._download_media_logic(media, {
          toastTarget: null,
          toast: { update: () => {} },
          toastPrefix: "批量下载",
          alertOnFail: false,
          addHistory: true,
          archive,
        })
  }

  private async _runConcurrentWorkers(pendingIds: string[], downloadType: DownloadType, concurrency: number, archive?: ArchiveBatch): Promise<void> {
    let cursor = 0
    const worker = async () => {
      while (!this.jobStopRequested) {
        const index = cursor++
        if (index >= pendingIds.length) return
        const awemeId = pendingIds[index]
        try {
          await this._downloadOne(awemeId, downloadType, archive)
        } catch {
          const media = this.dataService.feedMediaCache.get(awemeId)
          const fallbackMedia = { awemeId, desc: "下载异常" }
          const errorMessage = "处理作品时发生异常，请重试。"
          this._itemStatus[awemeId] = "failed"
          this._push_log("failed", "下载异常：" + errorMessage)
          this.markFailed(media || fallbackMedia, "unexpected_error", downloadType, errorMessage)
          await this._saveJobState()
          this.emit("stateChanged", this)
          this.emit("countsUpdated", this.getCounts())
        }
      }
    }
    const workerCount = Math.min(concurrency, pendingIds.length)
    await Promise.all(Array.from({ length: workerCount }, () => worker()))
  }
}
