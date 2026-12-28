import { afterEach, describe, expect, test } from "bun:test"

import type { AccountRuntimeAttach } from "../../../../src/cli/account-service/runtime-attach.js"
import { runWeb } from "../../../../src/cli/commands/web.js"
import { AccountAttachFailedError } from "../../../../src/protocol/runtime/app-service-types.js"
import { projectFolders } from "../../../helpers/directories.js"

const directories = { executionCwd: "/project", ...projectFolders("/project"), accountHome: "/home/test", userDataRoot: "/home/test/.flywheel" }
const LINK = "http://127.0.0.1:40999/#code=one-time"
afterEach(() => { process.exitCode = 0 })

/** Runs the command against a service that answers `openProject`, and a
 *  desktop that opens a browser or does not. Returns what happened in order. */
async function run(args: readonly string[], { openProject = async () => LINK, opens = true }: { readonly openProject?: () => Promise<string>; readonly opens?: boolean } = {}): Promise<readonly string[]> {
  const events: string[] = []
  const attach: AccountRuntimeAttach = {
    lane: "installed",
    socketPath: "socket",
    connectionPreface: () => new Uint8Array(),
    ensure: async () => { events.push("ensure"); return undefined },
    openProject: () => { events.push("open"); return openProject() },
    restart: () => Promise.reject(new Error("a web command never restarts")),
    confirmEnded: () => Promise.reject(new Error("a web command takes no person's word")),
    requestModule: () => Promise.reject(new Error("a web command sends no module request")),
    connectFeed: () => Promise.reject(new Error("a web command reads no feed")),
    forgetProject: () => Promise.reject(new Error("a web command forgets no project")),
    projects: { connect: () => Promise.reject(new Error("a web command shows no Projects view")), request: () => Promise.reject(new Error("a web command acts on no project")) },
    close: () => {},
  }
  await runWeb(args, directories, attach, async (url) => { events.push(`browser ${url}`); return opens }, { log: (line) => events.push(`out ${line}`), error: (line) => events.push(`err ${line}`) })
  return events
}

describe("flywheel web", () => {
  test("opens the service's link in the browser, and names the plain address without the code", async () => {
    expect(await run([])).toEqual(["ensure", "open", `browser ${LINK}`, "out Opened http://127.0.0.1:40999/ in your browser."])
    expect(process.exitCode).not.toBe(1)
  })
  test("prints the link with the code when no browser opens", async () => {
    const events = await run([], { opens: false })
    expect(events.at(-2)).toBe(`out ${LINK}`)
    expect(events.at(-1)).toStartWith("err Could not open the browser. Open the URL above manually.")
  })
  test("says why the project cannot open in the browser instead of claiming it opened", async () => {
    const events = await run([], { openProject: async () => { throw new Error("The web client is unavailable: the web client is not at /build/webview") } })
    expect(events).toEqual(["ensure", "open", "err flywheel web: The web client is unavailable: the web client is not at /build/webview"])
    expect(process.exitCode).toBe(1)
  })
  test("says in the words of every client why the project refuses to open", async () => {
    const refused = new AccountAttachFailedError("the raw reason", { kind: "open-on-another-system", since: Date.now() - 12.5 * 60_000, running: false })
    const events = await run([], { openProject: async () => { throw refused } })
    expect(events.at(-1)).toBe("err flywheel web: Flywheel cannot open this project: Flywheel on another system, such as a container, may have it open. It opened the project 12 minutes ago. Close it there, then open the project again. If it was killed, open the project in a terminal, which can confirm that it ended.")
    expect(process.exitCode).toBe(1)
  })
  test("rejects unknown arguments before attachment", async () => {
    expect(await run(["extra"])).toEqual([expect.stringContaining("err Unknown web argument: extra")])
    expect(process.exitCode).toBe(1)
  })
})
