import { spawnSync } from "node:child_process"
import * as fs from "node:fs"
import * as path from "node:path"
import { fileURLToPath } from "node:url"

import { EXECUTABLE_ROLES } from "../../../src/infra/platform/executable-roles.js"
import { accountServeDir } from "../../../src/infra/platform/files/paths.js"
import { sweepPersistentSpools } from "../../../src/infra/supervision/persistent/persistent-spool.js"
import { createProcessTemporaryDirectory, removeProcessTemporaryDirectory } from "../../../src/infra/process/process-temporary-directory.js"
import { openProject } from "../../../src/infra/projects/project-records.js"
import type { LaunchState } from "../../../src/infra/update/distribution/launch-state.js"
import { accountOfEarlierRelease, socketTemporaryRoot } from "../../helpers/directories.js"
import { harnessProcesses, processCwd, stopHarnessProcesses } from "../../helpers/real-process-fixture.js"
import { writeAccountConfig } from "../../release/lib/isolated-serve.js"
import { isSessionTitleRequest } from "./_session-title-request.js"

const REPO = fileURLToPath(new URL("../../../", import.meta.url))
const MODEL = "gpt-5"
const STEP_MS = 60_000
/** One screen row of each numbered reply line, so a scroll place is a row. */
export const REPLY_ROWS = 60
/** The width of each terminal. */
export const TERMINAL_COLUMNS = 140

const ASKED = /^(rows|stream|ask|late) ([a-z]+)$/m

type SseData = { readonly [key: string]: unknown }

function sse(data: SseData): string {
  return `data: ${JSON.stringify(data)}\n\n`
}

function chunk(delta: SseData, finish: string | null = null): string {
  return sse({ id: "fixture", object: "chat.completion.chunk", model: MODEL, choices: [{ index: 0, delta, finish_reason: finish }] })
}

function stream(chunks: readonly string[]): Response {
  return new Response([...chunks, "data: [DONE]\n\n"].join(""), { headers: { "content-type": "text/event-stream" } })
}

/** What the person asked last in a chat request, among the other user messages that the runtime adds. */
function lastAsked(body: unknown): RegExpExecArray | undefined {
  if (typeof body !== "object" || body === null || !("messages" in body) || !Array.isArray(body.messages)) return undefined
  const messages: readonly unknown[] = body.messages
  // A turn puts a numbered label on the line before the command. Title requests omit it.
  for (const message of messages.toReversed()) {
    if (typeof message !== "object" || message === null || !("role" in message) || message.role !== "user") continue
    if (!("content" in message) || typeof message.content !== "string") continue
    const asked = ASKED.exec(message.content)
    if (asked) return asked
  }
  return undefined
}

/** Answers `rows <word>` with numbered rows, `stream <word>` with one row at a
 *  time, `ask <word>` with a question, and `late <word>` with a question once
 *  the person had time to leave, and titles each chat by its word. */
function startProvider() {
  return Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(request) {
      if (new URL(request.url).pathname.endsWith("/models")) return Response.json({ object: "list", data: [{ id: MODEL, object: "model", created: 0, owned_by: "fixture" }] })
      const body: unknown = await request.json()
      const hasTools = typeof body === "object" && body !== null && "tools" in body && Array.isArray(body.tools) && body.tools.length > 0
      if (!hasTools || isSessionTitleRequest(body)) {
        const word = lastAsked(body)?.[2] ?? "other"
        return stream([chunk({ content: `TITLE: Chat ${word}\nSHORT: ${word}` }), chunk({}, "stop")])
      }
      const [, kind = "rows", word = "other"] = lastAsked(body) ?? []
      const row = (index: number): string => `- ${word} row ${String(index + 1).padStart(2, "0")}\n`
      if (kind === "ask" || kind === "late") {
        const id = `ask-${word}`
        if (JSON.stringify(body).includes(`"tool_call_id":"${id}"`)) return stream([chunk({ content: `${word} was answered` }), chunk({}, "stop")])
        if (kind === "late") await Bun.sleep(4_000)
        const question = { context: `The ${word} work needs a decision.`, question: `Proceed with ${word}?`, header: "Go", options: [{ label: "Yes" }, { label: "No" }] }
        return stream([chunk({ tool_calls: [{ index: 0, id, type: "function", function: { name: "ask_user", arguments: JSON.stringify(question) } }] }), chunk({}, "tool_calls")])
      }
      if (kind === "rows") return stream([chunk({ content: Array.from({ length: REPLY_ROWS }, (_value, index) => row(index)).join("") }), chunk({}, "stop")])
      const encoder = new TextEncoder()
      return new Response(new ReadableStream({
        async start(controller) {
          try {
            for (let index = 0; index < 1_000 && !request.signal.aborted; index += 1) {
              controller.enqueue(encoder.encode(chunk({ content: row(index) })))
              await Bun.sleep(100)
            }
            controller.close()
          } catch {
            // The turn was cut while a row was on its way.
          }
        },
      }), { headers: { "content-type": "text/event-stream" } })
    },
  })
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`
}

export interface TerminalPane {
  capture(): string
  /** The pane with its colors, which tell the tab in front from the others. */
  captureStyled(): string
  title(): string
  /** The desktop pages that the terminal wrote, each as `title;body`. */
  pages(): readonly string[]
  keys(...keys: string[]): void
  type(text: string): void
  /** Types a line and sends it, after the pause that tells a person's Enter from a paste. */
  submit(text: string): Promise<void>
  paste(text: string): void
  /** Waits until the screen satisfies `accept`, and answers it. */
  until(label: string, accept: (screen: string) => boolean): Promise<string>
  close(): void
}

/** One isolated account home with a fixture provider and one git project for
 *  each name, and the real terminals that a test starts in it. Every process
 *  runs from this checkout's source under that home, never on the person's
 *  account service. */
export async function createTerminalProjects(names: readonly string[]) {
  // Short and canonical: the service socket path has a length limit, and its
  // address is a hash of the account data root string.
  const root = fs.realpathSync(fs.mkdtempSync(path.join(socketTemporaryRoot(), "fw-tp-")))
  const accountHome = path.join(root, "h")
  const userDataRoot = path.join(accountHome, ".flywheel")
  const tmuxSocket = path.join(root, "tmux.sock")
  // Its projects keep their data in their own folders, where the tests read it.
  accountOfEarlierRelease(userDataRoot)
  const provider = startProvider()
  await writeAccountConfig(userDataRoot, { baseUrl: `http://127.0.0.1:${provider.port}/v1`, models: [MODEL] })

  const git = (cwd: string, ...args: string[]): void => {
    const run = spawnSync("git", ["-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", ...args], { cwd, encoding: "utf8", windowsHide: true })
    if (run.status !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr}`)
  }
  const projects = new Map(names.map((name) => {
    const project = path.join(root, name)
    fs.mkdirSync(project)
    fs.writeFileSync(path.join(project, `${name}-only.txt`), `${name}\n`)
    fs.writeFileSync(path.join(project, ".gitignore"), ".flywheel\n")
    git(project, "init", "-q", "-b", `branch-${name}`)
    git(project, "add", ".")
    git(project, "commit", "-q", "-m", name)
    return [name, project] as const
  }))
  /** The id of the project, whose entry this makes when nothing opened the project yet. */
  const idOf = (name: string): string => openProject(userDataRoot, rootOf(name)).id

  function rootOf(name: string): string {
    const project = projects.get(name)
    if (project === undefined) throw new Error(`no project ${name}`)
    return project
  }

  const tmux = (...args: string[]): string => {
    const result = spawnSync("tmux", ["-S", tmuxSocket, ...args], { encoding: "utf8", windowsHide: true })
    if (result.status !== 0) throw new Error(`tmux ${args.join(" ")} failed: ${result.stderr}`)
    return result.stdout
  }
  tmux("start-server", ";", "set-option", "-g", "exit-empty", "off")

  let panes = 0
  /** Starts one terminal in `cwd`, on `project`, optionally from a place that a predecessor left. */
  function open(options: { readonly project?: string; readonly cwd?: string; readonly place?: LaunchState; readonly env?: { readonly [name: string]: string }; readonly entry?: readonly string[] }): TerminalPane {
    const name = `terminal-${++panes}`
    let statePath: string | undefined
    if (options.place !== undefined) {
      statePath = path.join(root, `place-${panes}.json`)
      fs.writeFileSync(statePath, JSON.stringify(options.place), { mode: 0o600 })
    }
    const env = {
      HOME: accountHome,
      FLYWHEEL_DISABLE_AUTOUPDATE: "1",
      FLYWHEEL_TEST_SUPPRESS_AUTO_DIALOGS: "1",
      FLYWHEEL_INTERNAL_RELEASE_HARNESS: "account-service-isolation-v1",
      FLYWHEEL_INTERNAL_RELEASE_HUB_PORT: "0",
      FLYWHEEL_INTERNAL_RELEASE_HUB_RECORD: path.join(root, "hub.json"),
      ...(statePath === undefined ? {} : { FLYWHEEL_LAUNCH_STATE: statePath }),
      ...options.env,
    }
    const program = [...options.entry ?? [path.join(REPO, "bin", "flywheel")], ...(options.project === undefined ? [] : ["--project-root", rootOf(options.project)])]
    const command = `env -u FLYWHEEL_AGENT_SESSION_ID ${Object.entries(env).map(([key, value]) => `${key}=${shellQuote(value)}`).join(" ")} ${program.map(shellQuote).join(" ")}; echo "PANE-EXIT=$?"; sleep 600`
    const written = path.join(root, `${name}.out`)
    tmux("new-session", "-d", "-s", name, "-x", String(TERMINAL_COLUMNS), "-y", "40", "-c", options.cwd ?? root, "sh", "-c", command, ";", "pipe-pane", "-O", "-t", name, `cat >> ${shellQuote(written)}`)
    const pane: TerminalPane = {
      capture: () => tmux("capture-pane", "-p", "-t", name),
      captureStyled: () => tmux("capture-pane", "-e", "-p", "-t", name),
      title: () => tmux("display-message", "-p", "-t", name, "#{pane_title}").trim(),
      // oxlint-disable-next-line no-control-regex -- the page is a control sequence that BEL ends
      pages: () => fs.existsSync(written) ? [...fs.readFileSync(written, "utf8").matchAll(/\]777;notify;([^\x07]*)\x07/g)].map((match) => match[1] ?? "") : [],
      keys: (...keys) => { tmux("send-keys", "-t", name, ...keys) },
      type: (text) => { tmux("send-keys", "-t", name, "-l", text) },
      async submit(text) {
        pane.type(text)
        await Bun.sleep(600)
        pane.keys("Enter")
      },
      paste: (text) => { tmux("set-buffer", text, ";", "paste-buffer", "-p", "-t", name) },
      async until(label, accept) {
        const deadline = Date.now() + STEP_MS
        for (;;) {
          const screen = pane.capture()
          if (accept(screen)) return screen
          if (Date.now() > deadline) throw new Error(`${label} did not happen within ${STEP_MS}ms; last:\n${screen}`)
          await Bun.sleep(50)
        }
      },
      close: () => { tmux("kill-session", "-t", name) },
    }
    return pane
  }

  return {
    root, accountHome, userDataRoot, rootOf, idOf, open,
    /** The launch states that no successor consumed. */
    unreadPlaces: () => fs.existsSync(accountServeDir(userDataRoot, "dev")) ? fs.readdirSync(accountServeDir(userDataRoot, "dev")).filter((name) => name.startsWith("launch-state-")) : [],
    /** The records with `message` in the logs of the projects, as the terminals and the runtime wrote them. */
    records(message: string): readonly string[] {
      return [...projects.values()].flatMap((project) => {
        const directory = path.join(project, ".flywheel", "log")
        return fs.existsSync(directory) ? fs.readdirSync(directory).flatMap((file) => fs.readFileSync(path.join(directory, file), "utf8").split("\n").filter((line) => line.includes(message))) : []
      })
    },
    /** The process that runs the chats of a project, while the project is open. */
    executorOf(name: string): number | undefined {
      return harnessProcesses(root).find(({ command, pid }) => command.includes(EXECUTABLE_ROLES.projectExecutor) && !command.includes("supervisor") && processCwd(pid) === rootOf(name))?.pid
    },
    /** Ends every process of this account and removes its home. */
    async close(): Promise<void> {
      spawnSync("tmux", ["-S", tmuxSocket, "kill-server"], { windowsHide: true })
      const deadline = Date.now() + 15_000
      while (Date.now() < deadline && harnessProcesses(root).length > 0) await Bun.sleep(100)
      const remaining = stopHarnessProcesses([root])
      provider.stop(true)
      await sweepPersistentSpools()
      for (const stem of ["fw-ipc", "flywheel-native"] as const) await removeProcessTemporaryDirectory(await createProcessTemporaryDirectory(stem))
      fs.rmSync(root, { recursive: true, force: true })
      if (remaining.length > 0) throw new Error(`processes outlived the test: ${JSON.stringify(remaining)}`)
    },
  }
}
