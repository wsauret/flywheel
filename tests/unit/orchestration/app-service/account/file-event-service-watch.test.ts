import { describe, expect, spyOn, test } from "bun:test"

import { Log } from "../../../../../src/infra/diagnostics/log.js"
import type { OwnedCommandResult, OwnedCommandRunner } from "../../../../../src/infra/owned-command.js"
import type { NotificationEpisodeInput } from "../../../../../src/infra/substrate/events/notification-episode.js"
import { createFileEventServiceWatch, footprintMebibytes } from "../../../../../src/orchestration/app-service/account/file-event-service-watch.js"
import { ownedCommandResult } from "../../../../helpers/owned-command-fake.js"

/** `Log.create` answers one logger per service, so this is the watch's own. */
const logger = Log.create({ service: "file-event-service-watch" })
const HOUR_MS = 3_600_000
const RAISED_MS = 300_000
const PID = "334"

type TopAnswer = () => OwnedCommandResult | Promise<OwnedCommandResult>

const settle = () => new Promise<void>((resolve) => { setImmediate(resolve) })

/** The output that `top` gives for the daemon at `size`. */
function topOutput(size: string): string {
  return `Processes: 812 total, 4 running, 808 sleeping, 4210 threads\nPhysMem: 63G used (4G wired), 512M unused.\n\nPID  MEM   TIME\n${PID}  ${size}  01:50.71\n`
}

/** One account's watch over open projects, on a timer that the test fires by hand and a machine whose `top` output it sets. */
function watchFixture(options: { readonly platform?: NodeJS.Platform; readonly projects?: number } = {}) {
  const timers: { readonly fire: () => void; readonly delayMs: number }[] = []
  const commands: string[] = []
  let top: TopAnswer = () => ownedCommandResult(topOutput("6096K"))
  const run: OwnedCommandRunner = async (command, commandOptions) => {
    commandOptions?.signal?.throwIfAborted()
    commands.push(command.join(" "))
    return command[0] === "/usr/bin/pgrep" ? ownedCommandResult(`${PID}\n`) : top()
  }
  const heard: NotificationEpisodeInput[][] = Array.from({ length: options.projects ?? 1 }, () => [])
  const watch = createFileEventServiceWatch({
    run,
    platform: options.platform ?? "darwin",
    openProjects: () => heard.map((episodes) => (episode) => { episodes.push(episode) }),
    setTimer(fire, delayMs) {
      const timer = { fire, delayMs }
      timers.push(timer)
      return () => { if (timers.includes(timer)) timers.splice(timers.indexOf(timer), 1) }
    },
  })
  return {
    watch, heard, timers, commands,
    /** Fires the one pending timer, as its time comes, and lets its check end. */
    async nextCheck() {
      const timer = timers.shift()
      expect(timer).toBeDefined()
      timer?.fire()
      await settle()
    },
    answers(next: TopAnswer) { top = next },
    reads(size: string) { top = () => ownedCommandResult(topOutput(size)) },
  }
}

describe("the footprint that top reports", () => {
  test.each([
    ["6096K", 6096 / 1024], ["6096K+", 6096 / 1024], ["1025M-", 1025], ["1024M", 1024], ["41G", 41 * 1024], ["41G+", 41 * 1024], ["41G-", 41 * 1024],
  ])("reads %s", (size, mebibytes) => {
    expect(footprintMebibytes(topOutput(size), PID)).toBe(mebibytes)
  })

  test.each([
    ["no output", ""],
    ["no row of a process", "PID  MEM   TIME\n"],
    ["the row of another process", topOutput("41G").replace(`\n${PID} `, "\n999 ")],
    ["a size with no unit", topOutput("41")],
    ["a size with an unknown unit", topOutput("41X")],
  ])("refuses %s", (_name, output) => {
    expect(footprintMebibytes(output, PID)).toBeUndefined()
  })
})

describe("the watch of the macOS file-event service", () => {
  test("raises one warning above 1 GB in every open project, stays silent while it lasts, resolves it at 1 GB, and raises again on a recurrence", async () => {
    const f = watchFixture({ projects: 2 })
    using info = spyOn(logger, "info").mockImplementation(() => {})
    f.watch.start()
    expect(f.commands).toEqual([])
    f.reads("1025M+")
    await f.nextCheck()
    expect(f.heard[0]).toHaveLength(1)
    const raised = f.heard[0]?.[0]
    if (raised?.type !== "raise") throw new Error("The first check raised no warning")
    expect(raised.occurrence.severity).toBe("warning")
    expect(raised.occurrence.message).toEndWith(": sudo kill -9 $(pgrep -x fseventsd)")
    expect(raised.occurrence.message).toContain("/restart")
    expect(f.timers.map((timer) => timer.delayMs)).toEqual([RAISED_MS])

    f.reads("41G")
    await f.nextCheck()
    await f.nextCheck()
    expect(f.heard[0]).toHaveLength(1)
    expect(info).toHaveBeenCalledTimes(1)

    f.reads("1024M")
    await f.nextCheck()
    await f.nextCheck()
    expect(f.heard[0]).toEqual([raised, { type: "resolve", sourceId: raised.occurrence.sourceId }])
    expect(info).toHaveBeenCalledTimes(2)
    expect(f.timers.map((timer) => timer.delayMs)).toEqual([HOUR_MS])

    f.reads("2G")
    await f.nextCheck()
    expect(f.heard[0]?.at(-1)).toEqual(raised)
    expect(f.heard[1]).toEqual(f.heard[0] ?? [])
    await f.watch.dispose()
  })

  test("resolves what an earlier service left raised once its first check is healthy, and records nothing above debug", async () => {
    const f = watchFixture()
    using info = spyOn(logger, "info").mockImplementation(() => {})
    using warn = spyOn(logger, "warn").mockImplementation(() => {})
    f.watch.start()
    await f.nextCheck()
    await f.nextCheck()
    expect(f.heard[0]?.map((episode) => episode.type)).toEqual(["resolve"])
    expect(info).not.toHaveBeenCalled()
    expect(warn).not.toHaveBeenCalled()
    await f.watch.dispose()
  })

  test("tells a project that opens later what the last check found, and nothing before the first one", async () => {
    const f = watchFixture({ projects: 0 })
    const later: NotificationEpisodeInput[] = []
    const notify = (episode: NotificationEpisodeInput) => { later.push(episode) }
    f.watch.start()
    f.watch.projectOpened(notify)
    expect(later).toEqual([])
    f.reads("41G")
    await f.nextCheck()
    f.watch.projectOpened(notify)
    expect(later.map((episode) => episode.type)).toEqual(["raise"])
    await f.watch.dispose()
  })

  test.each<[string, TopAnswer]>([
    ["fails", () => ownedCommandResult("", 1)],
    ["times out", () => ({ ...ownedCommandResult(topOutput("6096K")), timedOut: true })],
    ["cannot be read", () => ownedCommandResult("no such table\n")],
    ["cannot start", () => Promise.reject(new Error("spawn refused"))],
  ])("a check that %s neither raises nor resolves, writes one record for its repeats, and leaves the next one scheduled", async (_name, answer) => {
    const f = watchFixture()
    using _info = spyOn(logger, "info").mockImplementation(() => {})
    using warn = spyOn(logger, "warn").mockImplementation(() => {})
    f.watch.start()
    f.answers(answer)
    await f.nextCheck()
    expect(f.heard[0]).toEqual([])
    expect(f.timers.map((timer) => timer.delayMs)).toEqual([HOUR_MS])
    f.reads("41G")
    await f.nextCheck()
    f.answers(answer)
    warn.mockClear()
    await f.nextCheck()
    await f.nextCheck()
    expect(warn).toHaveBeenCalledTimes(1)
    expect(f.heard[0]?.map((episode) => episode.type)).toEqual(["raise"])
    expect(f.timers.map((timer) => timer.delayMs)).toEqual([RAISED_MS])
    await f.watch.dispose()
  })

  test("checks nothing off macOS", async () => {
    const f = watchFixture({ platform: "linux" })
    f.watch.start()
    expect(f.timers).toEqual([])
    await f.watch.dispose()
  })

  test("disposal cancels the next check, and ends a running one without a statement, a record or a further check", async () => {
    const idle = watchFixture()
    idle.watch.start()
    await idle.watch.dispose()
    expect(idle.timers).toEqual([])
    idle.watch.start()
    expect(idle.timers).toEqual([])

    const f = watchFixture()
    using warn = spyOn(logger, "warn").mockImplementation(() => {})
    const ended = Promise.withResolvers<OwnedCommandResult>()
    f.watch.start()
    f.answers(() => ended.promise)
    await f.nextCheck()
    let disposed = false
    const disposal = f.watch.dispose().then(() => { disposed = true })
    await settle()
    expect(disposed).toBe(false)
    ended.resolve(ownedCommandResult(topOutput("41G")))
    await disposal
    expect(f.heard[0]).toEqual([])
    expect(f.timers).toEqual([])
    expect(warn).not.toHaveBeenCalled()
  })
})
