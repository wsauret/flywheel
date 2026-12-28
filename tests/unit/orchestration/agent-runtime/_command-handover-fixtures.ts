import { join } from "node:path"

import type { CommandHandover } from "../../../../src/infra/supervision/launch/command-handover"
import { asAsyncEventReadSurface, type AsyncEventWriter, type EventStoreReadSurface } from "../../../../src/infra/substrate/store/event-store-types"
import type { OwnedProcess, OwnedProcessExit } from "../../../../src/infra/supervision/launch/owned-subprocess"
import type { HandedOverCommand } from "../../../../src/infra/supervision/launch/owned-command-control"
import type { LauncherScope } from "../../../../src/infra/process-supervisor"
import type { CommandHandoverAuthority } from "../../../../src/orchestration/agent-runtime/background-execution/command-handover"
import type { CommandHandoverRow } from "../../../../src/orchestration/session/command-handover"
import type { SavedWorkRow } from "../../../../src/orchestration/session/control/saved-work"
import { projectStateDir } from "../../../../src/infra/platform/files/project-state-directory.js"

export type AdoptionAnswer = Awaited<ReturnType<LauncherScope["adoptOwned"]>>

export const USER_DATA_ROOT = "/home/a/.flywheel"

/** A command container a host drives: it exits when terminated, and it
 *  answers a handover as the test says its supervisor does. */
export function fakeContainer(events: string[], handover?: "handed_over" | "exited" | "unacknowledged") {
  const exit = Promise.withResolvers<OwnedProcessExit>()
  const end = (code: number | null): void => { exit.resolve({ code, signal: code === null ? "SIGTERM" : null, statusOf: "payload", ownership: "surrendered" }) }
  const owned: OwnedProcess = {
    pid: 4242,
    token: "owned:command",
    stdin: undefined,
    stdout: undefined,
    stderr: undefined,
    exited: exit.promise,
    terminate: async () => { events.push("terminate"); end(null); return await exit.promise },
    ...(handover === undefined ? {} : {
      handOver: async (request: CommandHandover) => {
        events.push(`handOver ${request.channel}`)
        if (handover === "exited") {
          end(3)
          return { kind: "exited" as const, exit: await exit.promise }
        }
        return { kind: handover }
      },
    }),
  }
  return { owned, end }
}

/** One executor's authority over a real store, whose launcher answers an
 *  adoption as `adopt` says and launches through `spawnOwned`, which is
 *  stopping for a replacement when `handsOver` says so, and whose keeper gives a host what `takeKept`
 *  says. A launcher that answers an adoption of a supervisor that is gone and
 *  left no record and launches nothing, and a keeper that holds nothing, are
 *  the defaults. */
export function handoverAuthority(input: {
  readonly reader: EventStoreReadSurface
  readonly writer: AsyncEventWriter
  readonly handsOver?: boolean | (() => boolean)
  readonly adopt?: (command: HandedOverCommand) => AdoptionAnswer | Promise<AdoptionAnswer>
  readonly spawnOwned?: LauncherScope["spawnOwned"]
  readonly takeKept?: CommandHandoverAuthority["takeKept"]
  readonly projectRoot?: string
}): CommandHandoverAuthority {
  const reader = asAsyncEventReadSurface(input.reader)
  return {
    reader,
    projectionReader: reader,
    writer: input.writer,
    launcher: {
      adoptOwned: async (command) => await input.adopt?.(command) ?? { kind: "ended", record: { kind: "absent" } },
      spawnOwned: input.spawnOwned ?? (async () => { throw new Error("this executor launches nothing") }),
    },
    userDataRoot: USER_DATA_ROOT,
    stateDir: projectStateDir(input.projectRoot ?? "/scratch/project"),
    lane: "dev",
    handsOver: () => typeof input.handsOver === "function" ? input.handsOver() : input.handsOver === true,
    takeKept: input.takeKept ?? (async () => undefined),
  }
}

/** The row of a script that a previous build saved, which waits for nothing. */
export const savedScriptRow = (owner: { readonly sessionId: string; readonly conversationId: string }, overrides: Partial<SavedWorkRow> = {}): Omit<SavedWorkRow, "version"> => ({
  ...owner, processId: "code-bg-previous", module: "code-mode", toolUseId: "toolu_code", description: "const rows = 1", startedAtMs: 1,
  account: "It made no calls.", commands: [], children: [], payload: {}, ...overrides,
})

/** A version 1 row for a command the previous build ran in `conversationId`
 *  of `sessionId`, with its log and record in `dir`. */
export function handedOverRow(dir: string, owner: { readonly sessionId: string; readonly conversationId: string }, overrides: Partial<CommandHandoverRow> = {}): CommandHandoverRow {
  return {
    version: 1,
    ...owner,
    processId: "bash-bg-previous",
    toolUseId: "toolu_previous",
    description: "bun run dev",
    logPath: join(dir, "flywheel-agent-bg-previous.log"),
    recordPath: join(dir, "flywheel-agent-bg-previous.outcome.json"),
    channel: "/home/a/.flywheel/serve-dev/h-0123456789abcdef.sock",
    token: "owned:previous",
    pid: 4343,
    startedAtMs: Date.now() - 60_000,
    ...overrides,
  }
}
