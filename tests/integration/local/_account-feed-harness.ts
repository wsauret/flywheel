import * as fs from "node:fs"
import * as path from "node:path"

import { createAccountRuntimeAttach } from "../../../src/cli/account-service/runtime-attach.js"
import { readRuntimeIdentity } from "../../../src/cli/account-service/runtime-identity-record.js"
import { serveLaneFor } from "../../../src/infra/platform/cli-subprocess.js"
import { accountServeRecordPath } from "../../../src/infra/platform/files/paths.js"
import { projectStateDir } from "../../../src/infra/platform/files/project-state-directory.js"
import { createClosedProjectChats } from "../../../src/orchestration/app-service/background/closed-project-chats.js"
import { createAccountFeedReader, type FeedProjectChats } from "../../../src/protocol/client/session/account-feed-reader.js"
import type { AccountFeedChat } from "../../../src/protocol/rpc/account-feed.js"
import type { RuntimeClient } from "../../../src/protocol/runtime/app-service-types.js"
import { isWorkingStatus } from "../../../src/protocol/session/status-protocol-types.js"
import { socketTemporaryRoot, projectFolders } from "../../helpers/directories.js"
import { removeWhenReleased } from "../../helpers/remove-when-released.js"
import { createIsolatedAccountRuntimeAttach, joinIsolatedAccountService, stopIsolatedAccountService } from "./_account-service.js"
import { writeFixtureAccountConfig } from "./_fixture-account.js"
import { attachProjectRuntime } from "./_project-runtime.js"

const LANE = serveLaneFor(process.execPath)
const MODEL = "fixture-model"
const STEP_MS = 30_000

type Row = Omit<AccountFeedChat, "announcedStop" | "usage">
/** A row without the fields that its other reads do not state: only its
 *  follower knows the announced stop, and only an open project has usage,
 *  whose values can be those of the row's last change. */
const rowOf = ({ announcedStop: _announced, usage: _usage, ...row }: AccountFeedChat): Row => row
const inOrder = (rows: readonly Row[]) => rows.toSorted((first, second) => first.id.localeCompare(second.id))

/** A provider that answers each turn at once, or once `release` runs while it is held. */
function startProvider() {
  let gate: PromiseWithResolvers<void> | undefined
  const chunk = (fields: { readonly [key: string]: unknown }) => `data: ${JSON.stringify({ id: "fixture", object: "chat.completion.chunk", model: MODEL, ...fields })}\n\n`
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0, idleTimeout: 60,
    async fetch(request) {
      if (new URL(request.url).pathname.endsWith("/models")) return Response.json({ object: "list", data: [{ id: MODEL, object: "model", created: 0, owned_by: "fixture" }] })
      await request.text()
      await gate?.promise
      return new Response([
        chunk({ choices: [{ index: 0, delta: { content: "Fixture answer." }, finish_reason: null }] }),
        chunk({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }),
        chunk({ choices: [], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } }),
        "data: [DONE]\n\n",
      ].join(""), { headers: { "content-type": "text/event-stream" } })
    },
  })
  return {
    port: server.port ?? 0,
    hold() { gate = Promise.withResolvers<void>() },
    release() { gate?.resolve(); gate = undefined },
    stop() { gate?.resolve(); return server.stop(true) },
  }
}

export async function until<T>(what: string, read: () => T | undefined | Promise<T | undefined>, detail: () => object | string = () => ""): Promise<T> {
  const deadline = Date.now() + STEP_MS
  for (;;) {
    const value = await read()
    if (value !== undefined) return value
    if (Date.now() > deadline) throw new Error(`timed out: ${what} ${JSON.stringify(detail())}`)
    await Bun.sleep(20)
  }
}

/** An isolated account service with projects of its own, a provider, and one
 *  reader of its account feed. */
export async function startFeedHarness() {
  // Short, because the service binds Unix sockets below it.
  const root = fs.realpathSync(fs.mkdtempSync(path.join(socketTemporaryRoot(), "fw-feed-")))
  const accountHome = path.join(root, "home")
  const userDataRoot = path.join(accountHome, ".flywheel")
  fs.mkdirSync(userDataRoot, { recursive: true })
  const provider = startProvider()
  await writeFixtureAccountConfig(userDataRoot, { port: provider.port, model: MODEL })
  // The service reads both from the environment that it starts with.
  const environment = { FLYWHEEL_PROJECT_IDLE_TIMEOUT_SECONDS: "0.2", FLYWHEEL_TEST_NO_UPDATE_CHECK: "1" }
  const before = Object.keys(environment).map((name) => [name, process.env[name]] as const)
  Object.assign(process.env, environment)
  const project = (name: string): string => {
    const projectRoot = path.join(root, name)
    fs.mkdirSync(path.join(projectRoot, ".git"), { recursive: true })
    return projectRoot
  }
  const directories = (projectRoot: string) => ({ accountHome, userDataRoot, ...projectFolders(projectRoot), executionCwd: projectRoot })
  const isolated = createIsolatedAccountRuntimeAttach(directories(project("start")))
  const attach = createAccountRuntimeAttach({ ...directories(path.join(root, "start")), allowPersistentProcesses: false }, {
    startRegisteredService: async () => false,
    launchRuntime: async (_options, report) => { await isolated.ensure(report) },
  })
  const breaks: string[] = []
  let reads = 0
  const reader = createAccountFeedReader({
    async connect(onData, signal) {
      try { await attach.connectFeed((chunk) => { reads += 1; onData(chunk) }, signal) } finally { if (!signal.aborted) breaks.push(new Date().toISOString()) }
    },
  })
  const listed = (projectRoot: string): FeedProjectChats | undefined => reader.projects().find((entry) => entry.root === projectRoot)

  /** The rows that a client of the open project joins from its own reads. */
  async function clientRows(client: RuntimeClient): Promise<readonly Row[]> {
    const [{ rows }, waiting, unread] = await Promise.all([client.query({ type: "snapshot" }), client.query({ type: "waitingSessionsSnapshot" }), client.query({ type: "unreadChatsSnapshot" })])
    const statuses = new Map((await client.query({ type: "statusSnapshot", sessionIds: rows.map((row) => row.id) })).views.map((entry) => [entry.sessionId, entry.view]))
    return rows.map((row) => {
      const asks = waiting.sessions.find((entry) => entry.sessionId === row.id)
      const stop = unread.stopped.find((entry) => entry.sessionId === row.id)
      return {
        id: row.id, title: row.title, ...(row.shortTitle === undefined ? {} : { shortTitle: row.shortTitle }),
        lastActiveAt: unread.turns[row.id] ?? Date.parse(row.createdAt ?? row.lastUpdated), active: row.lifecycleState === "active",
        working: isWorkingStatus(statuses.get(row.id) ?? undefined), unread: unread.unread.includes(row.id),
        ...(row.totalsLoading || row.diffStats === undefined ? {} : { diffStats: row.diffStats }),
        ...(asks === undefined ? {} : { question: { openedAt: asks.openedAt, ...(asks.question === undefined ? {} : { line: asks.question }) } }),
        ...(stop === undefined ? {} : { stopped: { ending: stop.ending, ...(stop.firstLine === undefined ? {} : { firstLine: stop.firstLine }), stoppedAt: stop.stoppedAt, stopKey: stop.stopKey } }),
      }
    })
  }

  /** The rows of a fold of the project's store that starts now. */
  async function storeRows(projectRoot: string): Promise<readonly Row[] | undefined> {
    const answer = await createClosedProjectChats({ projectRoot, place: () => projectStateDir(projectRoot) }, new AbortController().signal)({ id: "app", projectRoot })
    return answer?.chats.kind === "whole" ? answer.chats.rows.map(rowOf) : undefined
  }

  /** Waits until the feed says of the project what `read` answers at the same moment. */
  async function agrees(what: string, projectRoot: string, read: () => Promise<readonly Row[] | undefined>): Promise<readonly AccountFeedChat[]> {
    let last = ""
    return until(`the feed agrees ${what}`, async () => {
      // A read whose connection a restart of the service ended is taken again.
      const expected = await read().catch((error: unknown) => { last = String(error) })
      if (expected === undefined) return undefined
      const entry = listed(projectRoot)
      last = JSON.stringify({ expected, feed: entry })
      return entry?.chats.kind === "listed" && Bun.deepEquals(inOrder(expected), inOrder(entry.listed.map(rowOf))) ? entry.listed : undefined
    }, () => last)
  }

  return {
    root, project, provider, reader, breaks, attach,
    get reads() { return reads },
    listed,
    open: (projectRoot: string) => attachProjectRuntime(directories(projectRoot)),
    /** One attach that opens the project and lets it go, and rejects with the reason of a refusal. */
    async openOnce(projectRoot: string): Promise<void> {
      const once = createIsolatedAccountRuntimeAttach(directories(projectRoot))
      try { await once.openProject() } finally { once.close() }
    },
    state: (projectRoot: string, kind: string) => until(`${path.basename(projectRoot)} is ${kind}`, () => listed(projectRoot)?.state.kind === kind ? listed(projectRoot)?.state : undefined, () => listed(projectRoot) ?? "not named"),
    agreesWithClient: (what: string, projectRoot: string, client: RuntimeClient) => agrees(what, projectRoot, () => clientRows(client)),
    agreesWithStore: (what: string, projectRoot: string) => agrees(what, projectRoot, () => storeRows(projectRoot)),
    /** Starts one unattended headless chat, which hosts its own runtime and holds the project alone. */
    headless(projectRoot: string, task: string) {
      const child = Bun.spawn([process.execPath, "--conditions=browser", path.join(import.meta.dir, "..", "..", "..", "scripts", "dev.ts"), "--headless", "--unattended"], {
        cwd: projectRoot, stdin: "pipe", stdout: "pipe", stderr: "pipe", windowsHide: true,
        env: { PATH: process.env.PATH, HOME: accountHome, FLYWHEEL_PROJECT_ROOT: projectRoot, FLYWHEEL_AUTH_PROFILE: "default", FLYWHEEL_DISABLE_UPDATE_CHECK: "1" },
      })
      const send = (message: { readonly [key: string]: unknown }) => { child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`) }
      const output: string[] = []
      const done = (async () => {
        send({ id: 0, method: "initialize", params: { protocolVersion: 1, clientCapabilities: {} } })
        send({ id: 1, method: "session/new", params: { cwd: projectRoot, mcpServers: [] } })
        let buffered = ""
        for await (const chunk of child.stdout.pipeThrough(new TextDecoderStream())) {
          buffered += chunk
          const lines = buffered.split("\n")
          buffered = lines.pop() ?? ""
          for (const line of lines) {
            output.push(line)
            const message: unknown = JSON.parse(line)
            if (typeof message !== "object" || message === null || !("id" in message)) continue
            if (message.id === 1 && "result" in message && typeof message.result === "object" && message.result !== null && "sessionId" in message.result) {
              send({ id: 2, method: "session/prompt", params: { sessionId: message.result.sessionId, prompt: [{ type: "text", text: task }] } })
            }
            if (message.id === 2) child.stdin.end()
          }
        }
        return { exitCode: await child.exited, output, stderr: await new Response(child.stderr).text() }
      })()
      return { done }
    },
    /** Kills the service as a crash does. Its executors are left to their guardian. */
    async killService() {
      const pid = readRuntimeIdentity(accountServeRecordPath(userDataRoot, LANE))?.pid
      if (pid === undefined) throw new Error("no service runs")
      process.kill(pid, "SIGKILL")
      await joinIsolatedAccountService(userDataRoot)
    },
    servicePid: () => readRuntimeIdentity(accountServeRecordPath(userDataRoot, LANE))?.pid,
    log: () => fs.readdirSync(path.join(userDataRoot, "log")).filter((name) => name.endsWith(".jsonl")).flatMap((name) => fs.readFileSync(path.join(userDataRoot, "log", name), "utf8").split("\n").filter(Boolean)),
    async stop() {
      reader.close()
      attach.close()
      isolated.close()
      await stopIsolatedAccountService(userDataRoot)
      await provider.stop()
      for (const [name, value] of before) {
        if (value === undefined) Reflect.deleteProperty(process.env, name)
        else process.env[name] = value
      }
      removeWhenReleased(root, 30_000)
    },
  }
}
