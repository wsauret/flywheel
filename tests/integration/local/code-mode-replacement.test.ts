import { afterAll, expect, test } from "bun:test"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import * as path from "node:path"

import { SAVED_WORK_IN_FLIGHT_KIND } from "../../../src/orchestration/session/control/saved-work.js"
import { createReplacementHarness, openChat, sessionStatus, startHeldChat, until } from "./_replacement-harness.js"
import { SCRIPT_MODEL_PROMPT, SCRIPT_MOVED_DIRECTORY, SCRIPT_WEB_PATH, TASKS } from "./_replacement-provider.js"

// A script that runs at a planned replacement continues in the next build. Every process is the product's own: the
// account service, the project executor of each build with its Worker, and the supervisor of the script's command, over
// one store. Only the model and the web server are fixtures.
const harness = createReplacementHarness("code-mode-replacement")
const { tmp, provider, makeProject, disableModules, startSuccessor, stopAccountService, killAccountServiceUncleanly, replace, readStore, entriesCarrying } = harness

/** The saved script of a chat. It waits for the next build with its file, a build that claimed its row runs it once the file
 *  is gone, and nothing of it stays after its end. */
type SavedScript = "waits" | "claimed" | "runs" | "none"
async function savedScript(project: string, chat: string): Promise<SavedScript> {
  const rows = readStore(project, (reader) => reader.readInFlight(chat, SAVED_WORK_IN_FLIGHT_KIND))
  const files = [...new Bun.Glob("**/*").scanSync({ cwd: path.join(project, ".flywheel"), dot: true })].filter((file) => file.startsWith("saved-work"))
  if (rows.length === 0 && files.length === 0) return "none"
  expect(rows).toHaveLength(1)
  if (rows[0]?.payload.claimed !== true) return "waits"
  return files.length === 0 ? "runs" : "claimed"
}

afterAll(async () => {
  await harness.dispose()
}, 60_000)

test("a script continues on the next build from where it stopped, runs no finished call again, and keeps its directory and tools", async () => {
  const project = makeProject("project-script")
  mkdirSync(path.join(project, SCRIPT_MOVED_DIRECTORY))
  writeFileSync(path.join(project, "place.txt"), "launch")
  writeFileSync(path.join(project, SCRIPT_MOVED_DIRECTORY, "place.txt"), "moved")
  const page = `http://127.0.0.1:${provider.port}${SCRIPT_WEB_PATH}`
  provider.setScript(`// @options: {"background": true}
    const outcome = async (call) => { try { return await call } catch (error) { return "rejected: " + error.message } }
    const recall = () => outcome(tools.recall({ query: "fixture" }).then(() => "recalled"))
    const before = await Bun.file("place.txt").text()
    await tools.bash({ command: ${JSON.stringify(process.platform === "win32" ? "Add-Content finished.txt once" : "echo once >> finished.txt")} })
    const launch = [before, await recall()]
    const waited = await Promise.all([
      outcome(tools.bash({ command: ${JSON.stringify(provider.heldCommand("script-command"))} }).then(({ exit_code, output }) => exit_code + " " + output.trim())),
      outcome(fetch(${JSON.stringify(page)}).then((response) => response.text())),
      outcome(fetch(${JSON.stringify(page)}, { method: "POST", body: "data" }).then((response) => response.text())),
      outcome(llm(${JSON.stringify(SCRIPT_MODEL_PROMPT)})),
      outcome(agent(${JSON.stringify(TASKS.scriptChild)}, { persona: "explorer" })),
    ])
    return JSON.stringify({ launch, waited, after: [await Bun.file("place.txt").text(), await recall()], added: await outcome(tools.memory({})) })`)
  disableModules(["learning"])
  const first = await harness.attach(project)
  let chat: string
  try {
    chat = await startHeldChat(first.client, provider, "script")
    await until("the command started", async () => provider.commandStarted("script-command"), Boolean)
    await provider.entered("scriptChild")
    await until("each request arrived", async () => provider.scriptRequests(), ({ GET, POST, model }) => GET === 1 && POST === 1 && model === 1)
    await replace()
  } finally {
    await first.dispose()
  }
  expect(await savedScript(project, chat)).toBe("waits")

  // The next build has recall off and memory on.
  disableModules(["recall"])
  provider.continueOnSuccessor("script")
  await startSuccessor(tmp)
  await until("the script continues", () => savedScript(project, chat), (state) => state === "runs")
  await until("the reads run again", async () => provider.scriptRequests(), ({ GET, model }) => GET === 2 && model === 2)
  provider.releaseCommand("script-command")

  await until("the script's notice", async () => entriesCarrying(project, chat, "<code_script_notification>"), (count) => count > 0)
  // A second notice, of the script or of what it waited for, would follow at once.
  await Bun.sleep(500)
  expect(entriesCarrying(project, chat, "<code_script_notification>")).toBe(1)
  for (const marker of ["background_command_notification>", "subagent_notifications>"]) expect({ marker, count: entriesCarrying(project, chat, marker) }).toEqual({ marker, count: 0 })
  const [output] = readStore(project, (reader) => reader.read({ sessionId: chat, types: ["tool.execution_output.recorded"] }))
    .flatMap(({ payload }) => typeof payload.output === "string" && payload.output.startsWith("{") ? [payload.output] : [])
  expect(JSON.parse(output?.split("\n")[0] ?? "null")).toEqual({
    launch: ["launch", "recalled"],
    waited: [
      "0 fixture-command-finished",
      "fixture page",
      "rejected: Tool 'fetch' was cut by a restart of the runtime. Its effect may have completed. Check it before you call it again.",
      "fixture model answer",
      { summary: "Child finished the fixture task." },
    ],
    after: ["launch", "rejected: The recall tool is not available to this agent any more. Do not call recall again."],
    added: expect.stringContaining("rejected: Unknown tool 'memory'."),
  })
  // Each finished call ran once, the reads ran again, and the call with an unknown outcome did not.
  expect(readFileSync(path.join(project, "finished.txt"), "utf8").trim()).toBe("once")
  expect(provider.commandLaunchCount("script-command")).toBe(1)
  expect(provider.scriptRequests()).toEqual({ GET: 2, POST: 1, model: 2 })
  expect(readStore(project, (reader) => reader.read({ types: ["child_run.created"] }))).toHaveLength(1)
  expect(await savedScript(project, chat)).toBe("none")
  await stopAccountService()
}, 180_000)

test("a script in its call leaves the call at a replacement, is one background row while it waits, and crosses a second one before its command ends", async () => {
  const project = makeProject("project-call")
  provider.setScript(`return (await tools.bash({ command: ${JSON.stringify(provider.heldCommand("call-command"))} })).output.trim()`)
  disableModules([])
  const first = await harness.attach(project)
  let chat: string
  try {
    chat = await openChat(first.client, "script")
    await until("the command started", async () => provider.commandStarted("call-command"), Boolean)
    await replace()
  } finally {
    await first.dispose()
  }
  expect(entriesCarrying(project, chat, "because the runtime was replaced. A code_script_notification with its result will arrive. Do not run it again.")).toBe(1)
  for (const restart of ["the first", "the second"]) {
    expect({ restart, saved: await savedScript(project, chat) }).toEqual({ restart, saved: "waits" })
    await startSuccessor(tmp)
    await until(`the script continues after ${restart} restart`, () => savedScript(project, chat), (state) => state === "runs")
    // The page that is open across the restart and the terminal read these: one entry of the status, and the script's row.
    const viewer = await harness.attach(project)
    try {
      const status = await until("the script is listed", () => sessionStatus(viewer.client, chat), (view) => (view?.activeBackgroundCommands.length ?? 0) > 0 && view?.waitingOnBackgroundWork === true)
      const { range } = await viewer.client.query({ type: "outputWindow", sessionId: chat, request: { range: { anchor: { kind: "tail" }, maxBlocks: 64, maxBytes: 256_000 } } })
      if (range.kind !== "ok") throw new Error("the chat has no transcript")
      const rows = range.blocks.flatMap((block) => block.kind === "tool" ? [{ name: block.name, background: block.background, listed: status?.activeBackgroundCommands.some(({ toolUseId }) => toolUseId === block.id) }] : [])
      expect({ restart, count: status?.activeBackgroundCommands.length, rows }).toEqual({ restart, count: 1, rows: [{ name: "code", background: true, listed: true }, { name: "bash", background: true, listed: false }] })
    } finally {
      await viewer.dispose()
    }
    if (restart === "the first") await replace()
  }
  provider.releaseCommand("call-command")
  await until("the script's notice", async () => entriesCarrying(project, chat, "<code_script_notification>"), (count) => count > 0)
  await Bun.sleep(500)
  expect(entriesCarrying(project, chat, "fixture-command-finished")).toBe(1)
  expect(entriesCarrying(project, chat, "<status>completed</status>")).toBe(1)
  expect(provider.commandLaunchCount("call-command")).toBe(1)
  await stopAccountService()
}, 180_000)

test("a script that a crash ends after it continued is reported once by the next start, and never runs again", async () => {
  const project = makeProject("project-crash")
  provider.setScript(`return (await tools.bash({ command: ${JSON.stringify(provider.heldCommand("crash-command"))} })).output.trim()`)
  disableModules([])
  const first = await harness.attach(project)
  let chat: string
  try {
    chat = await openChat(first.client, "script")
    await until("the command started", async () => provider.commandStarted("crash-command"), Boolean)
    await replace()
  } finally {
    await first.dispose()
  }
  await startSuccessor(tmp)
  await until("the script continues", () => savedScript(project, chat), (state) => state === "runs")
  await killAccountServiceUncleanly()
  await startSuccessor(tmp)
  await until("the script's report", async () => entriesCarrying(project, chat, "because Flywheel ended unexpectedly while the script continued."), (count) => count > 0)
  await Bun.sleep(500)
  expect(entriesCarrying(project, chat, "<code_script_notification>")).toBe(1)
  expect(provider.commandLaunchCount("crash-command")).toBe(1)
  expect(await savedScript(project, chat)).toBe("none")
}, 180_000)
