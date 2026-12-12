import { expect, test } from "bun:test"
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { watchBrowserHandoff, writeBrowserHandoff, type BrowserHandoff } from "../../../../src/infra/platform/browser-handoff.js"
import { BROWSER_HANDOFF_VARIABLE } from "../../../../src/infra/platform/executable-roles.js"
import { temporaryDirectories } from "../../../helpers/directories.js"

const temporaryDirectory = temporaryDirectories()
const PAGE = "https://claude.com/cai/oauth/authorize?code=true&state=abc"

function handoff(path: string): Promise<BrowserHandoff> {
  return new Promise((resolve) => { watchBrowserHandoff(path, resolve) })
}

test("the helper writes its one http(s) URL argument and a newline to a new private file and exits 0, also behind Bun's entry path", () => {
  const directory = temporaryDirectory("browser-handoff-")
  const direct = join(directory, "direct.url")
  const compiled = join(directory, "compiled.url")

  expect(writeBrowserHandoff(["C:\\Flywheel\\flywheel.exe", PAGE], { [BROWSER_HANDOFF_VARIABLE]: direct })).toBe(0)
  expect(writeBrowserHandoff(["bun", "B:/~BUN/root/flywheel.exe", PAGE], { [BROWSER_HANDOFF_VARIABLE]: compiled })).toBe(0)

  expect(readFileSync(direct, "utf8")).toBe(`${PAGE}\n`)
  expect(readFileSync(compiled, "utf8")).toBe(`${PAGE}\n`)
  if (process.platform !== "win32") expect(statSync(direct).mode & 0o777).toBe(0o600)
})

test("the helper exits 1 and writes nothing for an existing file, a URL that is not http(s), other arguments, or a missing or relative path", () => {
  const directory = temporaryDirectory("browser-handoff-")
  const existing = join(directory, "existing.url")
  writeFileSync(existing, "first\n")
  const fresh = join(directory, "fresh.url")

  expect(writeBrowserHandoff(["flywheel", PAGE], { [BROWSER_HANDOFF_VARIABLE]: existing })).toBe(1)
  for (const argv of [["flywheel", "file:///etc/passwd"], ["flywheel", "ftp://example.com/file"], ["flywheel", "not a url"], ["flywheel"], ["flywheel", PAGE, PAGE]]) {
    expect(writeBrowserHandoff(argv, { [BROWSER_HANDOFF_VARIABLE]: fresh })).toBe(1)
  }
  expect(writeBrowserHandoff(["flywheel", PAGE], { [BROWSER_HANDOFF_VARIABLE]: "relative.url" })).toBe(1)
  expect(writeBrowserHandoff(["flywheel", PAGE], {})).toBe(1)

  expect(readFileSync(existing, "utf8")).toBe("first\n")
  expect(existsSync(fresh)).toBe(false)
})

test("the reader hands off the helper's URL and removes its file, refuses complete text that is no http(s) URL, and its stop removes the file", async () => {
  const directory = temporaryDirectory("browser-handoff-")
  const written = join(directory, "written.url")
  const refused = join(directory, "refused.url")
  const stopped = join(directory, "stopped.url")
  writeBrowserHandoff(["flywheel", PAGE], { [BROWSER_HANDOFF_VARIABLE]: written })
  writeFileSync(refused, "file:///etc/passwd\n")

  expect(await handoff(written)).toEqual({ kind: "url", url: PAGE })
  expect(await handoff(refused)).toEqual({ kind: "refused" })
  expect([existsSync(written), existsSync(refused)]).toEqual([false, false])

  const handoffs: BrowserHandoff[] = []
  const stop = watchBrowserHandoff(stopped, (found) => { handoffs.push(found) })
  writeBrowserHandoff(["flywheel", PAGE], { [BROWSER_HANDOFF_VARIABLE]: stopped })
  stop()
  expect(existsSync(stopped)).toBe(false)
  expect(handoffs).toEqual([])
})
