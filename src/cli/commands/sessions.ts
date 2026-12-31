import { existsSync } from "node:fs"
import { join } from "node:path"
import { projectStateDir } from "../../infra/platform/files/project-state-directory.js"
import { MOVE_NOTE } from "../../infra/projects/project-place.js"
import { UNTITLED_SESSION_TITLE } from "../../protocol/runtime/untitled-session.js"
import { errorMessage } from "../../infra/diagnostics/error-message.js"
import { Log } from "../../infra/diagnostics/log.js"
import { resolveEventStoreDbFile } from "../../infra/platform/files/paths.js"
import { sanitizePresentationText } from "../../infra/substrate/output/control-characters.js"
import { selectNeedsYou } from "../../protocol/client/session/needs-you.js"
import { groupSessionList } from "../../protocol/client/session/session-list-groups.js"
import type { RuntimeClient } from "../../protocol/runtime/app-service-types.js"
import { isWorkingStatus } from "../../protocol/session/status-protocol-types.js"
import { projectFailureText } from "../../protocol/client/copy/start-failure-copy.js"
import { createAccountRuntimeAttach } from "../account-service/runtime-attach.js"
import type { ProjectRuntimeOptions } from "../account-service/serve-launch.js"
import { launchRuntimeClient } from "../account-service/runtime-launch.js"

interface ListingDependencies {
  readonly connect: (options: ProjectRuntimeOptions) => Promise<{ client: Pick<RuntimeClient, "query">; dispose(): Promise<void> }>
  readonly log: (line: string) => void
  readonly error: (line: string) => void
}

async function connect(options: ProjectRuntimeOptions) {
  await Log.init({ stateDir: options.stateDir, print: false })
  const attach = createAccountRuntimeAttach(options)
  try {
    await attach.ensure(() => {})
    return await launchRuntimeClient({ ...options, attach })
  } catch (error) {
    attach.close()
    throw error
  }
}

async function readListing(client: Pick<RuntimeClient, "query">) {
  const [{ rows, errors: catalogErrors }, waiting, unread] = await Promise.all([
    client.query({ type: "snapshot" }),
    client.query({ type: "waitingSessionsSnapshot" }),
    client.query({ type: "unreadChatsSnapshot" }),
  ])
  const errors = catalogErrors.map(({ scope, sessionId, reason }) => `Could not read ${scope} for ${sessionId}: ${reason}`)
  const sessionIds = rows.filter((row) => row.lifecycleState === "active").map((row) => row.id)
  const working = new Set<string>()
  let statusAvailable = true
  if (sessionIds.length > 0) {
    // A busy executor can miss the status deadline after the catalog arrived.
    const status = await client.query({ type: "statusSnapshot", sessionIds }).catch((error: unknown) => {
      errors.push(`Could not read live session status: ${errorMessage(error)}`)
    })
    statusAvailable = status !== undefined
    for (const { sessionId, view } of status?.views ?? []) if (isWorkingStatus(view ?? undefined)) working.add(sessionId)
  }
  const grouped = groupSessionList({
    rows,
    needsYou: selectNeedsYou({ listed: rows, waiting, unread }),
    working: (row) => working.has(row.id),
    turns: unread.turns,
  })
  return {
    errors,
    chats: grouped.map(({ row, group, lastActiveAt }) => ({
      id: row.id,
      title: row.title,
      group: !statusAvailable && row.lifecycleState === "active" && group === "Recent" ? null : group,
      // A recovered chat can lack a usable date. Keep its ID available.
      lastActiveAt: Number.isFinite(lastActiveAt) ? new Date(lastActiveAt).toISOString() : null,
    })),
  }
}

async function projectListing(options: ProjectRuntimeOptions, io: ListingDependencies) {
  // The open answers for data that a cut move left between its places, and for chats that another Flywheel folder has.
  const none = !existsSync(resolveEventStoreDbFile(options.stateDir)) && !existsSync(join(options.stateDir, MOVE_NOTE)) && !existsSync(resolveEventStoreDbFile(projectStateDir(options.projectRoot)))
  if (none) return { chats: [], errors: [] }
  const runtime = await io.connect(options)
  try {
    return await readListing(runtime.client)
  } finally {
    await runtime.dispose()
  }
}

/** Prints project chats as text or one JSON array with --json. Returns 0 on
 *  success, 2 for bad arguments and 1 for a failed or incomplete read. */
export async function runSessionsList(
  args: readonly string[],
  options: ProjectRuntimeOptions,
  io: ListingDependencies = { connect, log: console.log, error: console.error },
): Promise<number> {
  const json = args[0] === "--json"
  const unexpected = args[json ? 1 : 0]
  if (unexpected !== undefined) {
    io.error(`Unexpected sessions list argument: ${sanitizePresentationText(unexpected)}. See flywheel sessions list --help.`)
    return 2
  }
  try {
    const { chats, errors } = await projectListing(options, io)
    if (json) io.log(JSON.stringify(chats))
    else if (chats.length === 0 && errors.length === 0) io.log("No sessions in this project.")
    else if (chats.length > 0) {
      const line = (id: string, group: string, time: string, title: string) =>
        `${id.padEnd(12)}  ${group.padEnd(9)}  ${time.padEnd(19)}  ${title}`
      io.log(line("ID", "Group", "Last active (UTC)", "Title"))
      for (const { id, title, group, lastActiveAt } of chats) {
        const time = lastActiveAt?.slice(0, 19).replace("T", " ") ?? "unknown"
        io.log(line(id, group ?? "unknown", time, sanitizePresentationText(title) || UNTITLED_SESSION_TITLE))
      }
    }
    for (const error of errors) io.error(sanitizePresentationText(error))
    return errors.length ? 1 : 0
  } catch (error) {
    io.error(`Could not list sessions: ${sanitizePresentationText(projectFailureText(error))}`)
    return 1
  }
}
