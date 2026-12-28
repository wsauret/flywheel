import { afterAll, beforeAll, expect, test } from "bun:test"

import { groupAccountSessions } from "../../../src/protocol/client/session/session-list-groups.js"
import { resolveEventStoreDbFile } from "../../../src/infra/platform/files/paths.js"
import { createSqliteEventStore } from "../../../src/infra/substrate/store/sqlite-event-store.js"
import { claimProjectServing } from "../../../src/orchestration/app-service/runtime/project-serving-lane.js"
import { startFeedHarness, until } from "./_account-feed-harness.js"
import { projectStateDir } from "../../../src/infra/platform/files/project-state-directory.js"
import { projectFolders } from "../../helpers/directories.js"

let h: Awaited<ReturnType<typeof startFeedHarness>>
beforeAll(async () => { h = await startFeedHarness() }, 60_000)
afterAll(async () => { await h.stop() }, 60_000)

test("the feed equals each project's own reads while it opens, works, closes, is changed by another lane, opens again, and is forgotten", async () => {
  const [first, second] = [h.project("first"), h.project("second")]
  const one = await h.open(first)
  const two = await h.open(second)
  const opened = await one.client.dispatch({ type: "chat.open" })
  const other = await two.client.dispatch({ type: "chat.open" })
  if (!opened.ok || opened.sessionId === undefined || !other.ok || other.sessionId === undefined) throw new Error("no chat opened")
  const chat = opened.sessionId
  await h.agreesWithClient("with an open project", first, one.client)
  await h.agreesWithClient("with another open project", second, two.client)

  // A turn that a person sends shows as work, then as one new stop.
  h.provider.hold()
  expect(await one.client.dispatch({ type: "session.activate", sessionId: chat })).toMatchObject({ ok: true })
  expect(await one.client.dispatch({ type: "session.send", sessionId: chat, input: "Do the fixture work" })).toMatchObject({ ok: true })
  await until("the chat works", () => h.listed(first)?.listed.find((row) => row.id === chat)?.working || undefined)
  h.provider.release()
  const stopped = await until("the chat stopped", () => h.listed(first)?.listed.find((row) => row.stopped !== undefined && !row.working))
  expect(stopped).toMatchObject({ working: false, stopped: { firstLine: "Fixture answer." }, announcedStop: stopped.stopped?.stopKey })
  await h.agreesWithClient("after a turn", first, one.client)
  // A client can show the messages of an open project's chat, with what the chat used beside them.
  await until("the feed states the usage that the catalog states", async () => {
    const catalog = (await one.client.query({ type: "snapshot" })).rows.find((row) => row.id === chat)
    const usage = h.listed(first)?.listed.find((row) => row.id === chat)?.usage
    return (catalog?.totalsLoading === false && catalog.totalTokens > 0 && usage !== undefined && !usage.totalsUpdating
      && usage.totalTokens === catalog.totalTokens && usage.durationMs === catalog.durationMs && usage.contextPercent === catalog.contextPercent) || undefined
  }, () => h.listed(first) ?? "not named")
  expect(groupAccountSessions({ projects: h.reader.projects() }).needsYou.map((entry) => entry.row.id)).toEqual([chat])

  // The feed holds no project open.
  await Promise.all([one.dispose(), two.dispose()])
  await h.state(first, "asleep")
  const closed = await h.agreesWithStore("after the close", first)
  expect(closed.find((row) => row.id === chat)).toMatchObject({ announcedStop: stopped.stopped?.stopKey })
  expect(closed.find((row) => row.id === chat)).not.toHaveProperty("usage")

  // Another lane has the project open, renames the chat, and refuses this one.
  const claim = await claimProjectServing(projectFolders(first), "installed")
  try {
    expect(await h.state(first, "held")).toEqual({ kind: "held", by: "installed" })
    const store = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(first)))
    store.append({ aggregateId: `session:${chat}`, sessionId: chat, type: "session.label.updated", version: 1, actor: "flywheel", timestamp: Date.now(), payload: { label: "Renamed there", shortLabel: "Renamed", name: "Renamed there", userNamed: true, lastUpdated: new Date().toISOString() } })
    await until("the rename shows", () => h.listed(first)?.listed.some((row) => row.title === "Renamed there") || undefined)
    store.close()
    expect(await h.openOnce(first).catch((error: unknown) => error)).toHaveProperty("message", expect.stringContaining("is open in the installed lane"))
    expect(await h.state(first, "held")).toEqual({ kind: "held", by: "installed" })
    expect(h.listed(first)?.listed.map((row) => row.title)).toContain("Renamed there")
  } finally {
    claim.leave(undefined)
    claim.release()
  }
  await h.state(first, "asleep")
  await h.agreesWithStore("after the other lane left", first)

  const again = await h.open(first)
  await h.agreesWithClient("after a reopen", first, again.client)
  const id = h.listed(first)?.id ?? ""
  expect(await h.attach.forgetProject(id)).toBe("in-use")
  await again.dispose()
  await h.state(first, "asleep")
  expect(await h.attach.forgetProject(id)).toBe("removed")
  await until("the forgotten project leaves", () => h.listed(first) === undefined || undefined)
  expect(await h.attach.forgetProject(id)).toBe("unknown")
  expect(h.listed(second)?.chats).toEqual({ kind: "listed" })
  expect(h.breaks).toEqual([])
}, 60_000)
