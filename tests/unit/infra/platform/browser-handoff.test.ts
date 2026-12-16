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

test("the helper writes a private URL file once, also behind Bun's entry path, and the reader consumes it", async () => {
  const directory = temporaryDirectory("browser-handoff-")
  const direct = join(directory, "direct.url")
  const compiled = join(directory, "compiled.url")

  expect(writeBrowserHandoff(["C:\\Flywheel\\flywheel.exe", PAGE], { [BROWSER_HANDOFF_VARIABLE]: direct })).toBe(0)
  expect(writeBrowserHandoff(["bun", "B:/~BUN/root/flywheel.exe", PAGE], { [BROWSER_HANDOFF_VARIABLE]: compiled })).toBe(0)
  expect(writeBrowserHandoff(["flywheel", "https://example.com/other"], { [BROWSER_HANDOFF_VARIABLE]: direct })).toBe(1)

  expect(readFileSync(direct, "utf8")).toBe(`${PAGE}\n`)
  expect(readFileSync(compiled, "utf8")).toBe(`${PAGE}\n`)
  if (process.platform !== "win32") expect(statSync(direct).mode & 0o777).toBe(0o600)
  expect(await handoff(direct)).toEqual({ kind: "url", url: PAGE })
  expect(existsSync(direct)).toBe(false)
})

test("the helper exits 1 and writes nothing for a URL that is not http(s), other arguments, or a missing or relative path", () => {
  const directory = temporaryDirectory("browser-handoff-")
  const fresh = join(directory, "fresh.url")

  for (const argv of [["flywheel", "file:///etc/passwd"], ["flywheel", "ftp://example.com/file"], ["flywheel", "not a url"], ["flywheel"], ["flywheel", PAGE, PAGE]]) {
    expect(writeBrowserHandoff(argv, { [BROWSER_HANDOFF_VARIABLE]: fresh })).toBe(1)
  }
  expect(writeBrowserHandoff(["flywheel", PAGE], { [BROWSER_HANDOFF_VARIABLE]: "relative.url" })).toBe(1)
  expect(writeBrowserHandoff(["flywheel", PAGE], {})).toBe(1)

  expect(existsSync(fresh)).toBe(false)
})

test("the reader removes a refused URL or a stopped handoff without opening it", async () => {
  const directory = temporaryDirectory("browser-handoff-")
  const refused = join(directory, "refused.url")
  const stopped = join(directory, "stopped.url")
  writeFileSync(refused, "file:///etc/passwd\n")

  expect(await handoff(refused)).toEqual({ kind: "refused" })
  expect(existsSync(refused)).toBe(false)

  const handoffs: BrowserHandoff[] = []
  const stop = watchBrowserHandoff(stopped, (found) => { handoffs.push(found) })
  writeBrowserHandoff(["flywheel", PAGE], { [BROWSER_HANDOFF_VARIABLE]: stopped })
  stop()
  expect(existsSync(stopped)).toBe(false)
  expect(handoffs).toEqual([])
})
