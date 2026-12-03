import { afterEach, describe, expect, it, vi } from "vitest"
import { ProfileDownloadState } from "../../src/core/download/ProfileDownloadState"
import { ProfileDownloadManager } from "../../src/handlers/profile/ProfileDownloadManager"
import { invalidPublicationRange, matchesPublicationRange } from "../../src/handlers/profile/PublicationRange"

const release = (day: number, hour = 0, minute = 0, second = 0) => new Date(2026, 11, day, hour, minute, second).getTime() / 1000

describe("publication date range", () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it("includes both local calendar days and can use just one bound", () => {
    const range = { from: "2026-12-02", to: "2026-12-04" }
    expect(matchesPublicationRange(release(1, 23, 59, 59), range)).toBe(false)
    expect(matchesPublicationRange(release(2), range)).toBe(true)
    expect(matchesPublicationRange(String(release(4, 23, 59, 59)), range)).toBe(true)
    expect(matchesPublicationRange(release(5), range)).toBe(false)
    expect(matchesPublicationRange(release(5), { ...range, to: "" })).toBe(true)
    expect(matchesPublicationRange(release(1), { ...range, from: "" })).toBe(true)
    expect(matchesPublicationRange(undefined, range)).toBe(false)
    expect(matchesPublicationRange(undefined, { from: "", to: "" })).toBe(true)
  })

  it("keeps the batch selection inside the dates and blocks reversed dates", async () => {
    vi.useFakeTimers()
    vi.stubGlobal("window", { addEventListener() {} })
    vi.spyOn(ProfileDownloadState, "migrateLegacyStorage").mockResolvedValue()
    vi.spyOn(ProfileDownloadState, "pruneOldStates").mockResolvedValue()
    const profile = { profileKey: "fixture" }
    const feedMediaCache = new Map([
      ["1", { createTime: release(1) }],
      ["2", { createTime: release(2) }],
      ["3", { createTime: release(3) }],
      ["4", {}],
    ])
    const dataService = { isProfilePage: () => true, getProfileContext: () => profile, feedMediaCache }
    const manager = new ProfileDownloadManager({ mediaHandler: {} as never, dataService: dataService as never })
    manager.jobState = { ...ProfileDownloadState.create_default(profile), knownIds: [...feedMediaCache.keys()] }
    manager.markSelectAll(true)
    expect([...manager.selectedIds]).toEqual(["1", "2", "3", "4"])

    manager.setPublicationRange({ from: "2026-12-02", to: "2026-12-02" })
    expect(manager.getCounts().selected).toBe(1)
    manager.markSelect("4", true)
    manager.markSelectMany(["1", "2", "3"], true)
    manager.markSelectAll(true)
    expect([...manager.selectedIds]).toEqual(["2"])

    const reversed = { from: "2026-12-04", to: "2026-12-02" }
    expect(invalidPublicationRange(reversed)).toBe(true)
    manager.setPublicationRange(reversed)
    await expect(manager.startJob()).rejects.toThrow("开始日期不能晚于结束日期")
  })
})
