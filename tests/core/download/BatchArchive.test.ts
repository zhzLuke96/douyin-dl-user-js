import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { ArchiveHistory, parseArchiveJSON, type ArchiveRecord } from "../../../src/core/download/ArchiveHistory"
import { ArchiveBatch, BatchDestination, DIRECTORY_PERMISSION_ERROR } from "../../../src/core/download/BatchArchive"
import { Downloader } from "../../../src/core/download/Downloader"
import { Config } from "../../../src/core/Config"
import { MediaHandler } from "../../../src/handlers/MediaHandler"
import { archiveAuthorDirectory } from "../../../src/utils/authorDirectory"

const directoryId = "00000000-0000-4000-a000-000000000001"
const image = { workId: "1", kind: "image", index: 1 } as const
const video = { workId: "1", kind: "video", index: 2 } as const
const IMAGE_URL = "https://example.invalid/photo"
const VIDEO_URL = "https://example.invalid/clip"

describe("batch archive", () => {
  let folder: string
  let records: ArchiveRecord[]
  let history: ArchiveHistory
  let root: FileSystemDirectoryHandle
  let subdirectory: FileSystemDirectoryHandle
  let queryPermission: ReturnType<typeof vi.fn>
  let picker: ReturnType<typeof vi.fn>
  let failClose: boolean

  beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), "dy-dl-archive-test-"))
    records = []
    failClose = false
    queryPermission = vi.fn().mockResolvedValue("granted")
    const getFileHandle =
      (base: string) =>
      async (name: string, { create = false } = {}) => {
        const path = join(base, name)
        if (!create && !(await readdir(base)).includes(name)) throw new DOMException("missing", "NotFoundError")
        if (create) await writeFile(path, "", { flag: "a" })
        return {
          getFile: async () => new Blob([await readFile(path)]),
          createWritable: async () => {
            let blob: Blob
            return {
              write: async (value: Blob) => {
                blob = value
              },
              close: async () => {
                if (failClose) throw new DOMException("test close", "QuotaExceededError")
                await writeFile(path, Buffer.from(await blob.arrayBuffer()))
              },
              abort: async () => {},
            }
          },
        }
      }
    subdirectory = {
      name: "theme",
      queryPermission,
      requestPermission: queryPermission,
      isSameEntry: async (handle: FileSystemHandle) => handle === subdirectory,
      getFileHandle: getFileHandle(folder),
      removeEntry: async (name: string) => rm(join(folder, name)),
    } as unknown as FileSystemDirectoryHandle
    const children = new Map<string, FileSystemDirectoryHandle>()
    root = {
      ...subdirectory,
      name: "creator",
      isSameEntry: async (handle: FileSystemHandle) => handle === root,
      resolve: async (handle: FileSystemHandle) => (handle === subdirectory ? ["theme"] : null),
      getDirectoryHandle: async (name: string) => {
        const prior = children.get(name)
        if (prior) return prior
        const path = join(folder, name)
        await mkdir(path)
        const child = {
          ...subdirectory,
          name,
          isSameEntry: async (handle: FileSystemHandle) => handle === child,
          getFileHandle: getFileHandle(path),
          removeEntry: async (name: string) => rm(join(path, name)),
        } as unknown as FileSystemDirectoryHandle
        children.set(name, child)
        return child
      },
    } as unknown as FileSystemDirectoryHandle
    const directories = new Map()
    const settings = new Map()
    history = new ArchiveHistory()
    vi.spyOn(history, "directories").mockImplementation(async () => [...directories.values()])
    vi.spyOn(history, "saveDirectory").mockImplementation(async (directory, remember) => {
      directories.set(directory.id, directory)
      if (remember) settings.set("root", directory.id)
    })
    vi.spyOn(history, "directory").mockImplementation(async (id) => directories.get(id))
    vi.spyOn(history, "setting").mockImplementation(async (key) => settings.get(key))
    vi.spyOn(history, "saveSetting").mockImplementation(async (key, value) => {
      settings.set(key, value)
    })
    vi.spyOn(history, "record").mockImplementation(async (file) => {
      records.push(file)
    })
    vi.spyOn(history, "forMedia").mockImplementation(async (media) =>
      records.filter((item) => item.workId === media.workId && item.kind === media.kind && item.index === media.index),
    )
    const session = new Map()
    vi.stubGlobal("sessionStorage", { getItem: session.get.bind(session), setItem: session.set.bind(session), removeItem: session.delete.bind(session) })
    picker = vi.fn()
    vi.stubGlobal("window", { showDirectoryPicker: picker })
    let lock: Promise<unknown> = Promise.resolve()
    vi.stubGlobal("navigator", {
      locks: {
        request: (_name: string, action: () => Promise<unknown>) => {
          const next = lock.then(action)
          lock = next.catch(() => {})
          return next
        },
      },
    })
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    await rm(folder, { recursive: true })
  })

  function batch(force = false) {
    return new ArchiveBatch({ id: directoryId, label: "theme", handle: subdirectory }, force, history)
  }

  it("remembers the root, selects a child, and restores it after a page reload", async () => {
    const destination = new BatchDestination(history)
    await destination.initialize()
    picker.mockResolvedValueOnce(root).mockResolvedValueOnce(subdirectory)
    await destination.select(false)
    await destination.select(true)
    expect(picker).toHaveBeenLastCalledWith({ mode: "readwrite", startIn: root })
    const archive = await destination.batch(false)
    expect(archive?.directory.label).toBe("creator / theme")
    const reload = new BatchDestination(history)
    expect((await reload.batch(false))?.directory.id).toBe(archive?.directory.id)
    expect(reload.root?.handle).toBe(root)
  })

  it("requires explicit recovery after cancellation or permission loss", async () => {
    const destination = new BatchDestination(history)
    await destination.initialize()
    picker.mockRejectedValueOnce(new DOMException("cancel", "AbortError"))
    await destination.select(false)
    await expect(destination.batch(false)).rejects.toThrow("已取消")
    picker.mockResolvedValueOnce(root)
    await destination.select(false)
    queryPermission.mockResolvedValue("denied")
    await expect(destination.batch(false)).rejects.toThrow(DIRECTORY_PERMISSION_ERROR)
    const reload = new BatchDestination(history)
    await expect(reload.batch(false)).rejects.toThrow(DIRECTORY_PERMISSION_ERROR)
    await reload.authorize(root)
    await expect(reload.batch(false)).rejects.toThrow(DIRECTORY_PERMISSION_ERROR)
    reload.useDefault()
    await expect(reload.batch(false)).resolves.toBeUndefined()
  })

  it("refuses a picker result outside the remembered root", async () => {
    const destination = new BatchDestination(history)
    await destination.initialize()
    picker.mockResolvedValueOnce(root).mockResolvedValueOnce({ name: "outside" })
    await destination.select(false)
    await destination.select(true)
    await expect(destination.batch(false)).rejects.toThrow("请选择已记住根目录下的子目录")
  })

  it("saves a mixed album to a single directory and fetches only the missing item on retry", async () => {
    const downloader = new Downloader()
    const anchor = vi.spyOn(downloader, "download_blob")
    const handler = new MediaHandler(downloader)
    const features = Config.global.features
    const previous = features.using_downloader
    features.using_downloader = "aria2"
    vi.spyOn(handler, "_build_filename").mockReturnValue("sample")
    vi.spyOn(downloader, "download_postprocess").mockImplementation(async (blob) => ({ blob }))
    let failVideo = true
    const fetcher = vi.fn(async (url: string, options?: RequestInit) => {
      if (options?.method === "HEAD") return new Response(null, { headers: { "content-type": "image/png" } })
      if (url === VIDEO_URL && failVideo) return new Response(null, { status: 503 })
      return url === IMAGE_URL ? new Response(new Blob(["image"], { type: "image/png" })) : new Response(new Blob(["video"], { type: "video/mp4" }))
    })
    vi.stubGlobal("fetch", fetcher)
    const work = { awemeId: "1", images: [{ urlList: [IMAGE_URL] }, { video: { playApi: VIDEO_URL } }] }
    const options = { addHistory: false, alertOnFail: false, toast: { update: () => {} } }
    try {
      const partial = await handler._download_media_logic(work, { ...options, archive: batch() })
      expect(partial).toMatchObject({ ok: false, message: expect.stringContaining("1/2") })
      expect(records).toEqual([expect.objectContaining(image)])
      expect(await readdir(folder)).toEqual(["sample_1.png"])
      failVideo = false
      fetcher.mockClear()
      expect(await handler._download_media_logic(work, { ...options, archive: batch() })).toEqual({ ok: true })
      expect(fetcher.mock.calls).toEqual([[VIDEO_URL]])
      expect(records[1]).toMatchObject(video)
      expect(await readFile(join(folder, "sample_2.mp4"), "utf8")).toBe("video")
      expect(anchor).not.toHaveBeenCalled()
    } finally {
      features.using_downloader = previous
    }
  })

  it("preserves different files with the same name and makes separate copies when forced", async () => {
    const first = new Blob(["one"])
    const second = new Blob(["two"])
    await Promise.all([batch().save(image, first, "sample.png"), batch().save(video, second, "sample.png")])
    expect(await readFile(join(folder, "sample.png"), "utf8")).toBe("one")
    expect(await readFile(join(folder, "sample (2).png"), "utf8")).toBe("two")
    await batch().save(video, second, "sample.png")
    expect(await readdir(folder)).toHaveLength(2)
    const forced = batch(true)
    expect(await forced.hasFile(image)).toBe(false)
    await forced.save(image, first, "sample.png")
    expect(await forced.hasFile(image)).toBe(true)
    expect(await readdir(folder)).toContain("sample (3).png")
    await writeFile(join(folder, "sample (2).png"), "bad")
    expect(await batch().hasFile(video)).toBe(false)
  })

  it("records only a closed file and keeps write errors from falling back", async () => {
    const downloader = new Downloader()
    const anchor = vi.spyOn(downloader, "download_blob")
    const fetcher = vi.fn(async () => new Response(new Blob(["sample"], { type: "video/mp4" })))
    vi.stubGlobal("fetch", fetcher)
    failClose = true
    const result = await downloader.download_file_with_error(VIDEO_URL, "sample", [IMAGE_URL], {
      silent: true,
      mediaType: "video",
      archiveSink: (blob, filename) => batch().save(video, blob, filename),
    })
    expect(result).toMatchObject({ ok: false, saveFailed: true, error_msg: expect.stringContaining("配额") })
    expect(records).toHaveLength(0)
    expect(await readdir(folder)).toEqual([])
    expect(anchor).not.toHaveBeenCalled()
    expect(fetcher).toHaveBeenCalledTimes(1)
  })

  it("projects imported JSON onto the history schema and rejects path traversal", async () => {
    await batch().save(image, new Blob(["sample"]), "sample.png")
    const json = (files: unknown[]) => JSON.stringify({ format: "dy-dl-local-archive", version: 1, files })
    expect(parseArchiveJSON(json([{ ...records[0], extra: "ignored" }]))).toEqual(records)
    expect(() => parseArchiveJSON(json([{ ...records[0], filename: "../outside" }]))).toThrow("无效记录")
    expect(() => parseArchiveJSON(json([{ ...records[0], workId: 1 }]))).toThrow("无效记录")
  })

  it("keeps mixed media together under the actual author and reuses that folder after a nickname change", async () => {
    const batch = new ArchiveBatch({ id: directoryId, label: "creator", handle: root }, false, history, true)
    const authorA = archiveAuthorDirectory({ authorInfo: { uid: "10", nickname: "same/name" } })!
    const authorB = archiveAuthorDirectory({ authorInfo: { uid: "20", nickname: "same/name" } })!
    const [sameAuthorImage, sameAuthorVideo, otherAuthor] = await Promise.all([batch.forAuthor(authorA), batch.forAuthor(authorA), batch.forAuthor(authorB)])
    expect(sameAuthorImage).toBe(sameAuthorVideo)
    expect(otherAuthor.directory.id).not.toBe(sameAuthorImage.directory.id)
    await sameAuthorImage.save(image, new Blob(["image"]), "sample.png")
    await sameAuthorVideo.save(video, new Blob(["video"]), "sample.mp4")
    await otherAuthor.save({ ...image, workId: "2" }, new Blob(["other"]), "sample.png")
    const refreshed = new ArchiveBatch(batch.directory, false, history, true)
    const renamed = await refreshed.forAuthor(archiveAuthorDirectory({ authorInfo: { uid: "10", nickname: "new name" } })!)
    expect(renamed.directory.id).toBe(sameAuthorImage.directory.id)
    expect(await renamed.hasFile(image)).toBe(true)
    expect(await readdir(join(folder, "10_same_name"))).toEqual(["sample.mp4", "sample.png"])
    expect(await readFile(join(folder, "20_same_name", "sample.png"), "utf8")).toBe("other")
    expect(archiveAuthorDirectory({ authorInfo: { uid: 0, nickname: "no stable identity" } })).toBeUndefined()
  })
})
