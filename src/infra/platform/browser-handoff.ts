import { readFileSync, rmSync, writeFileSync } from "node:fs"
import { isAbsolute } from "node:path"

import { BROWSER_HANDOFF_VARIABLE, userArguments } from "./executable-roles.js"

// The browser handoff passes one page from a program that Flywheel runs, such
// as the Claude CLI's login, to the Flywheel process that runs it. The program
// runs this executable as its `BROWSER`, in the program's own environment; the
// Flywheel process opens the page in the person's environment. The handoff is
// one file: the helper writes the URL and a newline, and the newline marks a
// complete write, because the reader can see the file between its exclusive
// create and the write.

/** How often the reader checks for the handoff file. */
const HANDOFF_POLL_MS = 100

function webUrl(text: string): URL | undefined {
  const url = URL.parse(text)
  return url !== null && (url.protocol === "http:" || url.protocol === "https:") ? url : undefined
}

/**
 * The helper role: writes its one user argument, an http(s) URL, to the new file that `BROWSER_HANDOFF_VARIABLE`
 * names in `env`. It creates the file exclusively and readable by this user only, and never replaces a file. The
 * URL is written as the URL parser prints it, which holds no newline. Returns the exit code: 0 when the file holds
 * the URL, 1 when the path is not absolute, the arguments are not one http(s) URL, or the file exists or cannot be
 * written.
 */
export function writeBrowserHandoff(argv: readonly string[], env: { readonly [name: string]: string | undefined }): 0 | 1 {
  const path = env[BROWSER_HANDOFF_VARIABLE]
  const [argument, ...rest] = userArguments(argv)
  const url = argument === undefined || rest.length > 0 ? undefined : webUrl(argument)
  if (path === undefined || !isAbsolute(path) || url === undefined) return 1
  try {
    writeFileSync(path, `${url.href}\n`, { flag: "wx", mode: 0o600 })
    return 0
  } catch {
    return 1
  }
}

/** What the reader found in a complete handoff file: a page to open, or text that is not one http(s) URL. */
export type BrowserHandoff = { readonly kind: "url"; readonly url: string } | { readonly kind: "refused" }

/**
 * Waits for the handoff file at `path`. The first complete write is removed and goes to `onHandoff`, once; later
 * checks stop. It checks the path on a timer, not with `fs.watch`: a watcher reports the file's create before the
 * helper's write, so it needs the same check again, and a check of one path every 100 ms during a login costs
 * nothing that a person can see. Returns the stop function, which ends the checks and removes the file, also one
 * that a later helper wrote.
 */
export function watchBrowserHandoff(path: string, onHandoff: (handoff: BrowserHandoff) => void): () => void {
  const check = (): void => {
    let text: string
    try {
      text = readFileSync(path, "utf8")
    } catch {
      return
    }
    if (!text.endsWith("\n")) return
    clearInterval(timer)
    rmSync(path, { force: true })
    const url = webUrl(text.slice(0, -1))
    onHandoff(url === undefined ? { kind: "refused" } : { kind: "url", url: url.href })
  }
  const timer = setInterval(check, HANDOFF_POLL_MS)
  return () => {
    clearInterval(timer)
    rmSync(path, { force: true })
  }
}
