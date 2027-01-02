import { describe, expect, spyOn, test } from "bun:test"
import * as fs from "node:fs"
import { refusingProfileStore } from "../../../../helpers/module-kernel.js"
import type { RuntimeUiPatchInput } from "../../../../../src/protocol/runtime/runtime-ui-protocol-types.js"
import type { AccountService } from "../../../../../src/orchestration/app-service/account/account-service.js"
import { AUTOMATIC_CONVERSION_MAX_LIVE_BYTES, createProjectStorage, createStorageReclaims, type StorageReclaimHost } from "../../../../../src/orchestration/app-service/account/projects/project-storage.js"
import type { NotificationEpisodeInput } from "../../../../../src/infra/substrate/events/notification-episode.js"
import type { StoreReclaimResult } from "../../../../../src/orchestration/workspace-state/store-reclaim.js"
import { formatStorageBytes } from "../../../../../src/protocol/store-reclaim.js"
import { createStorageService } from "../../../../../src/orchestration/modules/reclaim-storage/service.js"
import { refusingEventWriter } from "../../../../helpers/event-writer-doubles.js"
import { asAsyncEventReadSurface } from "../../../../../src/infra/substrate/store/event-store-types.js"
import { projectAt, canonicalTestDirectory, temporaryDirectories, testDirectories } from "../../../../helpers/directories.js"
import { resolveEventStoreDbFile } from "../../../../../src/infra/platform/files/paths.js"
import { prepareWorkspaceState } from "../../../../../src/orchestration/workspace-state/workspace-state.js"
import { inMemoryEventReader } from "../../../../helpers/in-memory-event-reader.js"
import { join } from "node:path"
import { Log } from "../../../../../src/infra/diagnostics/log.js"
import type { DebugLogRecordInput } from "../../../../../src/infra/diagnostics/debug-log.js"
import { isRecord } from "../../../../../src/infra/guards/record.js"
import { projectStateDir } from "../../../../../src/infra/platform/files/project-state-directory.js"

const temporary = temporaryDirectories()

const usage = { storeBytes: 4096, reclaimableBytes: 2048, supersededBytes: 0, liveBytes: 2048, incremental: true }

function service(storage: ReturnType<typeof createProjectStorage> | undefined) {
  const published: RuntimeUiPatchInput[] = []
  const notified: NotificationEpisodeInput[] = []
  const created = createStorageService({
    notify: async (episode) => { notified.push(episode) },
    projectionReader: asAsyncEventReadSurface(inMemoryEventReader([])),
    eventWriter: refusingEventWriter({}),
    onStored: () => () => {},
    onFrontendEvent: () => () => {},
    profileStore: refusingProfileStore(),
    authProfileId: () => { throw new Error("the storage service reads no auth profile") },
    publish: (input) => { published.push(input); return undefined },
    ...(storage === undefined ? {} : { storage }),
  })
  return { created, published, notified }
}


/** The account's reclaims over a project service whose close, reclaim job,
 *  and reopen the case settles. */
function reclaims() {
  const closes: string[] = []
  const ended = Promise.withResolvers<StoreReclaimResult>()
  const reopened = Promise.withResolvers<void>()
  const secondReopen = Promise.withResolvers<void>()
  // The hosts the run's reopens made, as an open makes its host while it opens.
  const reopenHosts: StorageReclaimHost[] = []
  const projects: Pick<AccountService<{ dispose(): Promise<void> }>, "closeFor" | "open"> = {
    closeFor: async (root, _reason, _step, work) => { closes.push(root); return work(() => {}) },
    open: async () => {
      reopenHosts.push(open())
      if (reopenHosts.length === 2) secondReopen.resolve()
      await reopened.promise
      return { dispose: async () => {} }
    },
  }
  const created = createStorageReclaims({ projects: () => projects, maintenance: { reclaim: () => ended.promise } })
  /** The host one open of the project gets. */
  const open = (): StorageReclaimHost => created.host(projectAt("/work/alpha"), testDirectories("/work/alpha"))
  return { host: open(), open, reopenHosts, closes, ended, reopened, secondReopen: secondReopen.promise }
}

/** A store from an older release that converts by itself: its file is large,
 *  and little of it is live. */
const olderStore = { storeBytes: 2 * AUTOMATIC_CONVERSION_MAX_LIVE_BYTES, reclaimableBytes: 0, supersededBytes: 0, liveBytes: 4096, incremental: false }

/** What the system answers for a volume with `freeBytes` free. */
function volume(freeBytes: number): fs.StatsFs {
  return { type: 0, bsize: 1, frsize: 1, blocks: freeBytes, bfree: freeBytes, bavail: freeBytes, files: 0, ffree: 0 }
}
const roomyVolume = volume(1024 ** 4)

async function capturedLog<T>(work: () => Promise<T>): Promise<{ readonly value: T; readonly records: readonly DebugLogRecordInput[] }> {
  const records: DebugLogRecordInput[] = []
  await Log.init({ forward: (record) => { records.push(record) } })
  try {
    return { value: await work(), records }
  } finally {
    await Log.closeGlobal()
  }
}

describe("the storage module service", () => {
  test("publishes the whole view each time the kernel reports usage, and reads nothing itself", () => {
    const storage = createProjectStorage("/scratch/absent/.flywheel/flywheel.sqlite", { start: () => "started", claimAutomaticTry: () => false, last: () => undefined, takeAnnouncement: () => undefined })
    const { created, published } = service(storage)
    expect(created.view()).toEqual({ usage: null, lastReclaim: null })

    storage.report(usage)

    expect(published).toEqual([{ cursor: { scope: "workspace", domain: "reclaim_storage" }, payload: { kind: "reclaim_storage.changed", storage: { usage: { storeBytes: 4096, reclaimableBytes: 2048 }, lastReclaim: null } } }])
    created.dispose()
    storage.report(usage)
    expect(published).toHaveLength(1)
  })

  test("answers before closing, blocks another reclaim until reopening, and announces the result once", async () => {
    const run = reclaims()
    const answered = Promise.resolve().then(() => run.host.start("command"))
    expect(await answered).toBe("started")
    for (let turn = 0; turn < 16; turn++) await Promise.resolve()
    expect(run.closes).toEqual([])
    expect(run.host.start("command")).toBe("running")
    run.ended.resolve({ outcome: { kind: "reclaimed", beforeBytes: 4 * 1024 ** 3, afterBytes: 1024 ** 3, rowsDeleted: 3 } })
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(run.host.start("command")).toBe("running")
    expect(run.closes).toEqual(["/work/alpha"])
    run.reopened.resolve()
    await new Promise<void>((resolve) => setImmediate(resolve))

    const storage = createProjectStorage("/scratch/absent/.flywheel/flywheel.sqlite", run.host)
    const reopened = service(storage)
    reopened.created.start?.()
    reopened.created.start?.()
    expect(reopened.notified).toEqual([{ type: "raise", occurrence: expect.objectContaining({ title: "Storage reclaimed", message: "Reclaimed 3.0 GiB: 4.0 GiB to 1.0 GiB" }) }])
    const again = service(storage)
    again.created.start?.()
    expect(again.notified).toEqual([])
    expect(run.host.start("command")).toBe("started")
    // The command logs its outcome before reopening the project.
    await run.secondReopen
    expect(run.closes).toEqual(["/work/alpha", "/work/alpha"])
  })

  test("an idle project converts a store from an older release once per open through the command's run, with no notification", async () => {
    const run = reclaims()
    const path = join(temporary("flywheel-storage-convert-"), "flywheel.sqlite")
    const storage = createProjectStorage(path, run.host)
    storage.report(olderStore)

    const { value: converted, records } = await capturedLog(async () => {
      const started = storage.convertOlderStore()
      expect(storage.convertOlderStore()).toBe(false)
      run.ended.resolve({ outcome: { kind: "reclaimed", beforeBytes: olderStore.storeBytes, afterBytes: 1024 ** 3, rowsDeleted: 0 }, rebuild: { rebuiltBytes: 1024 ** 3, verifyMs: 7 } })
      run.reopened.resolve()
      await Bun.sleep(1)
      return started
    })

    expect(converted).toBe(true)
    expect(run.closes).toEqual(["/work/alpha"])
    // The log is the one of the whole process, so only the records of this service count.
    expect(records.filter((record) => record.type === "log.info").map((record) => record.payload).filter((payload) => isRecord(payload) && payload.service === "storage-reclaim")).toEqual([
      expect.objectContaining({ message: "storage reclaim done", trigger: "automatic", beforeBytes: olderStore.storeBytes, afterBytes: 1024 ** 3, rebuiltBytes: 1024 ** 3, verifyMs: 7, durationMs: expect.any(Number) }),
    ])
    // The open the run's reopen made shows the run and announces nothing.
    const reopenHost = run.reopenHosts[0]
    if (!reopenHost) throw new Error("the run did not reopen the project")
    const reopened = createProjectStorage(path, reopenHost)
    const view = service(reopened)
    view.created.start?.()
    expect(view.notified).toEqual([])
    expect(view.created.view().lastReclaim).toMatchObject({ outcome: { kind: "reclaimed" } })
    // That open tries no conversion of its own, so a refused run never loops.
    reopened.report(olderStore)
    expect(reopened.convertOlderStore()).toBe(false)
    expect(run.closes).toHaveLength(1)
    // A later open of the project tries again.
    const later = createProjectStorage(path, run.open())
    later.report(olderStore)
    expect(later.convertOlderStore()).toBe(true)
    expect(run.closes).toHaveLength(2)
    await run.secondReopen
  })

  test.each([
    ["a store with 8 GiB of live data", { ...olderStore, liveBytes: AUTOMATIC_CONVERSION_MAX_LIVE_BYTES }, roomyVolume],
    ["a store already in incremental mode", { ...olderStore, incremental: true }, roomyVolume],
    ["a disk short of the space a rebuild needs", olderStore, volume(olderStore.liveBytes)],
  ])("no conversion starts for %s, and the open tries none again", (_case, declined, disk) => {
    using statfs = spyOn(fs, "statfsSync").mockReturnValue(disk)
    const run = reclaims()
    const storage = createProjectStorage(join(temporary("flywheel-storage-convert-"), "flywheel.sqlite"), run.host)
    storage.report(declined)
    expect(storage.convertOlderStore()).toBe(false)
    statfs.mockReturnValue(roomyVolume)
    storage.report(olderStore)
    expect(storage.convertOlderStore()).toBe(false)
    expect(run.closes).toEqual([])
  })

  test("the preview counts the superseded bytes the last idle plan reported, without planning them itself, and asks for one copy of the live data", () => {
    const projectRoot = canonicalTestDirectory(temporary("flywheel-storage-preview-"))
    prepareWorkspaceState(testDirectories(projectRoot)).generation.release()
    const storage = createProjectStorage(resolveEventStoreDbFile(projectStateDir(projectRoot)), undefined)
    // The store holds superseded rows that only the reported plan counts.
    storage.report({ ...usage, supersededBytes: 3 * 1024 ** 3 })

    using _statfs = spyOn(fs, "statfsSync").mockReturnValue(volume(0))
    const preview = storage.preview()

    const needed = (storage.usage()?.liveBytes ?? 0) + 256 * 1024 ** 2
    expect(preview).toMatchObject({
      freeBytes: 0,
      neededBytes: needed,
      refusal: `Free ${formatStorageBytes(needed)} more on the disk that holds ${join(projectRoot, ".flywheel")} to reclaim storage.`,
    })
    // A fresh store has no free pages and no retired rows.
    expect(preview?.reclaimableBytes).toBe(3 * 1024 ** 3)
    expect(storage.usage()?.supersededBytes).toBe(3 * 1024 ** 3)
  })

  test("refuses the command where no account service serves the project", () => {
    const { created } = service(undefined)
    expect(created.reclaim()).toMatchObject({ ok: false })
    expect(created.preview()).toBeNull()
  })
})
