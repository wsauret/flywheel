/** What this computer keeps of an agent on a cloud machine, so that a later machine or a later runtime continues its work:
 *  one in-flight cell of the agent's session, and one file with the newest capture of its files (ARCH-RUNTIME-100). */

import { randomUUID } from "node:crypto"
import { mkdir, open, readdir, readFile, rename, rm } from "node:fs/promises"
import { dirname, join } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { Option, Schema } from "effect"
import { Log } from "../../../../../infra/diagnostics/log.js"
import { CLOUD_WORK_DIR } from "../../../../../infra/platform/files/paths.js"
import { projectStateDir, type ProjectStateDir } from "../../../../../infra/platform/files/project-state-directory.js"
import { errnoCode } from "../../../../../infra/platform/files/system-error.js"
import type { AsyncEventStateReadSurface, AsyncEventWriter, InFlightPayload } from "../../../../../infra/substrate/store/event-store-types.js"
import type { HeldCapture, WorkState } from "../files/machine-work.js"
import { folderMove, foldersWithoutRecord } from "../../../../workspace-state/fact-folders.js"
import type { DirectoryNames } from "../directory-names.js"
import { agentOrigin, HOLD_IN_FLIGHT_KIND, ownerCell, OwnerSchema, type HoldOwner } from "./machine-holds.js"

const log = Log.create({ service: "cloud-agents" })

export const AGENT_IN_FLIGHT_KIND = "cloud-machine.agent"
/** A session has one cell. */
const KEY = "agent"

/** The folder in a project's data folder in which its runtime keeps the private Git directories and the captures of its agents. */
export const agentWorkRoot = (stateDir: ProjectStateDir): string => join(stateDir, CLOUD_WORK_DIR)

export const capturesFolder = (stateDir: ProjectStateDir): string => join(agentWorkRoot(stateDir), "captures")
export const privateGitFolder = (stateDir: ProjectStateDir): string => join(agentWorkRoot(stateDir), "git")

const Paths = Schema.Array(Schema.String)
const PositionFields = { base: Schema.String, conflicts: Paths, conflicted: Schema.Number, blocked: Schema.Number }

const AgentSchema = Schema.Struct({
  version: Schema.Literal(1),
  /** A cell that came with a second store names the project alone: the work can land by any installation and lane. */
  owner: Schema.Struct({ ...OwnerSchema.fields, installation: Schema.optionalKey(Schema.String), lane: Schema.optionalKey(Schema.String) }),
  /** The reading of the directory that the agent began with. A new machine gets its checkout from it. */
  start: Schema.Struct({
    /** Stored by its lasting name (`DirectoryNames`). */
    directory: Schema.String,
    commit: Schema.String,
    ignoreRules: Schema.Struct({ excludes: Schema.String, pathspecs: Paths }),
    checkout: Schema.Struct({
      format: Schema.String, head: Schema.String, shallow: Schema.String, branch: Schema.optionalKey(Schema.String),
      lineEndings: Schema.Record(Schema.String, Schema.String),
    }),
  }),
  work: Schema.Struct({ ...PositionFields, merging: Schema.optionalKey(Schema.Struct(PositionFields)) }),
  /** The request of the machine that got the agent's files last, and the names of the state that it got. Another state
   *  since then is progress. */
  placedOn: Schema.optionalKey(Schema.Struct({
    request: Schema.String, from: Paths,
    /** `works`: the agent uses the machine, so its end is a loss. The others say why it can be gone without a new one:
     *  its agent waits for a Resume, its age ended it, its project got other paths, or its loss is in `losses` already. */
    phase: Schema.Literals(["works", "rested", "limit", "moved", "lost"]),
    /** The folders of the project whose paths the machine has. Absent in a cell of a build
     *  before 2026-12-27, whose project was at its first path with its data in it. */
    folders: Schema.optionalKey(Schema.Struct({ workTree: Schema.String, stateDir: Schema.String })),
    /** The commands that run on the machine, by their session, as their calls state them. */
    commands: Schema.Record(Schema.String, Paths),
  })),
  /** The machines lost since the agent last made progress. */
  losses: Schema.Number,
  /** The agent's run ended, and its changes did not land. They stay for a Resume or a later attempt. */
  settled: Schema.optionalKey(Schema.Literal(true)),
  /** The session of the earlier attempt whose kept changes this agent continues. */
  continues: Schema.optionalKey(Schema.String),
})
const decodeAgent = Schema.decodeUnknownOption(AgentSchema, { onExcessProperty: "error" })
export type AgentState = Omit<typeof AgentSchema.Type, "version" | "owner">
/** The folders of a project whose paths a machine has. */
export type MachineFolders = NonNullable<NonNullable<AgentState["placedOn"]>["folders"]>

/** The cell of a store that joins the project `addressName`. */
export function joinedAgent(payload: InFlightPayload, addressName: string): InFlightPayload {
  const cell = Option.getOrUndefined(decodeAgent(payload))
  if (cell === undefined) return payload
  const { owner, start } = cell
  const moved = folderMove(foldersWithoutRecord(owner.projectRoot), foldersWithoutRecord(addressName))
  return { ...cell, owner: { projectRoot: addressName }, start: { ...start, directory: moved(start.directory) ?? start.directory } }
}

/** The lasting name of the work tree that an agent's cell states, or undefined for a form that this release does not know. */
export const workTreeName = (payload: InFlightPayload | undefined): string | undefined => Option.getOrUndefined(decodeAgent(payload))?.start.directory

type PlacementNote = Partial<Pick<NonNullable<AgentState["placedOn"]>, "phase" | "commands">>

/** Preserve identity when a command or phase report needs no durable write. */
export function notePlacement(agent: AgentState, about: PlacementNote): AgentState {
  if (agent.placedOn === undefined) return agent
  const placedOn = { ...agent.placedOn, ...about }
  return isDeepStrictEqual(placedOn, agent.placedOn) ? agent : { ...agent, placedOn }
}

/** Count a loss only once across restarts. A change since placement resets the streak. */
export function afterLoss(agent: AgentState, held: HeldCapture | undefined): AgentState {
  const { placedOn, work: { base } } = agent
  if (placedOn === undefined || placedOn.phase === "lost") return agent
  const losses = placedOn.from.includes(held?.work ?? base) ? agent.losses + 1 : 1
  return { ...agent, losses, placedOn: { ...placedOn, phase: "lost" } }
}

interface ResumePoint { readonly work: WorkState; readonly held: HeldCapture | undefined }

/** Where another machine continues: at the newest capture, or without one at the state that the machine last received. A
 *  merge that no capture holds counts for nothing, because the next landing finds the same conflict again. */
export function resumePoint({ merging: _merging, ...position }: WorkState, newest: HeldCapture | undefined): ResumePoint {
  // An exit between a landing and the end of its capture leaves work that the project has already.
  if (newest === undefined || newest.work === position.base) return { work: position, held: undefined }
  return { work: { ...position, base: newest.base, conflicts: newest.conflicts }, held: newest }
}

const CaptureHeaderSchema = Schema.fromJsonString(Schema.Struct({
  version: Schema.Literal(1), directory: Schema.String, base: Schema.String, work: Schema.String, changed: Paths, conflicts: Paths, omitted: Paths, atMs: Schema.Number,
}))
const decodeHeader = Schema.decodeUnknownSync(CaptureHeaderSchema)
const decodeKnownHeader = Schema.decodeUnknownOption(CaptureHeaderSchema)
const NEWLINE = 0x0a
/** The end of the name of a capture that is not whole yet. */
const PENDING = ".tmp"
export const isWholeCapture = (name: string): boolean => !name.endsWith(PENDING)

/** The kept capture in `content` as one of the work tree that `name` names. */
export function captureOf(name: string, content: Uint8Array): Uint8Array {
  const end = content.indexOf(NEWLINE)
  return Buffer.concat([Buffer.from(JSON.stringify({ ...decodeHeader(Buffer.from(content.subarray(0, end)).toString("utf8")), directory: name })), content.subarray(end)])
}

async function contentOf(file: string): Promise<Buffer | undefined> {
  try { return await readFile(file) } catch (error) {
    if (errnoCode(error) === "ENOENT") return undefined
    throw error
  }
}

export interface AgentStates {
  /** Undefined for a session that has none. Drops a state that came with a copy of another project, which it
   *  names. Rejects if the state or ownership cannot be verified, so the agent cannot start over. */
  read(sessionId: string): Promise<AgentState | undefined>
  write(sessionId: string, state: AgentState): Promise<void>
  /** Every session that has a state. */
  sessions(): Promise<readonly string[]>
  /** The newest capture that was kept, or undefined for none. */
  capture(sessionId: string): Promise<HeldCapture | undefined>
  /** Replaces the kept capture of the work tree `directory`, all or nothing. */
  keep(sessionId: string, directory: string, held: HeldCapture): Promise<void>
  /** Where the capture of a session is kept, as a person finds it. */
  fileOf(sessionId: string): string
  /** Forgets the capture, because its work landed. */
  dropCapture(sessionId: string): Promise<void>
  /** Forgets the state and the capture. */
  drop(sessionId: string): Promise<void>
  /** The sessions that were deleted with their states, whose captures stay behind, with the work tree of each. */
  orphans(): Promise<readonly { readonly sessionId: string; readonly directory: string }[]>
}

export function createAgentStates({ owner, names, stateDir, reader, writer, installationOf = lane => lane === owner.lane ? owner.installation : undefined }: {
  readonly installationOf?: (lane: HoldOwner["lane"]) => string | undefined
  readonly owner: HoldOwner
  readonly names: DirectoryNames
  readonly stateDir: ProjectStateDir
  readonly reader: Pick<AsyncEventStateReadSurface, "readInFlight" | "sessionsWithInFlight">
  readonly writer: Pick<AsyncEventWriter, "putInFlight" | "dropInFlight">
}) {
  const folder = capturesFolder(stateDir)
  const fileOf = (sessionId: string): string => join(folder, sessionId)
  const sessions = (): Promise<readonly string[]> => reader.sessionsWithInFlight(AGENT_IN_FLIGHT_KIND)
  const dropCapture = (sessionId: string): Promise<void> => rm(fileOf(sessionId), { force: true })
  const drop = async (sessionId: string): Promise<void> => {
    await writer.dropInFlight(sessionId, AGENT_IN_FLIGHT_KIND, KEY)
    await dropCapture(sessionId)
  }
  const load = async (sessionId: string, placement?: typeof OwnerSchema.Type) => {
    const [cell, duplicate] = await reader.readInFlight(sessionId, AGENT_IN_FLIGHT_KIND)
    let state = cell && Option.getOrUndefined(decodeAgent(cell.payload))
    if (duplicate || (cell && (cell.key !== KEY || !state))) throw new Error("This release of Flywheel cannot read what the agent left of its work on a cloud machine. The work stays in place. Retry with a release that can read it.")
    if (state && state.owner.projectRoot !== owner.projectRoot) {
      log.info("the state of an agent on a cloud machine that came with a copied project was dropped", { sessionId })
      await drop(sessionId)
      state = undefined
    }
    const origin = await agentOrigin({ reader, writer, sessionId, current: owner, saved: state?.owner, installationOf, placement })
    if (!state) return { ...origin, state: undefined }
    const { version: _version, owner: { projectRoot }, ...agent } = state
    const { start, placedOn } = agent
    const folders = placedOn?.folders ?? { workTree: start.directory, stateDir: projectStateDir(projectRoot) }
    const directory = names.directoryOf(start.directory)
    return { ...origin, state: { ...agent, start: { ...start, directory }, ...(placedOn === undefined ? {} : { placedOn: { ...placedOn, folders } }) } }
  }
  const states: AgentStates = {
    read: async (sessionId) => (await load(sessionId)).state,
    async write(sessionId, { start, ...state }) {
      // Without a setup here, only work that joined can be there.
      const by = owner.installation === undefined ? { projectRoot: owner.projectRoot } : ownerCell(owner)
      await writer.putInFlight(sessionId, AGENT_IN_FLIGHT_KIND, KEY, { version: 1, owner: by, start: { ...start, directory: names.nameOf(start.directory) }, ...state })
    },
    dropCapture,
    sessions,
    async capture(sessionId) {
      const content = await contentOf(fileOf(sessionId))
      if (content === undefined) return undefined
      const end = content.indexOf(NEWLINE)
      const { version: _version, directory: _directory, ...held } = decodeHeader(content.subarray(0, end).toString("utf8"))
      return { ...held, pack: Uint8Array.from(content.subarray(end + 1)) }
    },
    async keep(sessionId, directory, { pack, ...header }) {
      const file = fileOf(sessionId)
      const pending = `${file}.${randomUUID()}${PENDING}`
      await mkdir(dirname(file), { recursive: true, mode: 0o700 })
      try {
        const handle = await open(pending, "wx", 0o600)
        try {
          await handle.writeFile(`${JSON.stringify({ version: 1, directory: names.nameOf(directory), ...header })}\n`)
          await handle.writeFile(pack)
        } finally { await handle.close() }
        await rename(pending, file)
      } catch (error) {
        await rm(pending, { force: true })
        throw error
      }
    },
    fileOf,
    drop,
    async orphans() {
      const files = await readdir(folder).catch(() => [])
      if (files.length === 0) return []
      const known = new Set([...await sessions(), ...await reader.sessionsWithInFlight(HOLD_IN_FLIGHT_KIND)])
      return (await Promise.all(files.filter((name) => !known.has(name)).map(async (name) => {
        const content = !isWholeCapture(name) ? undefined : await contentOf(join(folder, name)).catch(() => undefined)
        const header = content && Option.getOrUndefined(decodeKnownHeader(content.subarray(0, content.indexOf(NEWLINE)).toString("utf8")))
        if (header) return [{ sessionId: name, directory: names.directoryOf(header.directory) }]
        // Nothing names what a write left that an exit cut.
        if (!isWholeCapture(name)) await rm(join(folder, name), { force: true })
        return []
      }))).flat()
    },
  }
  return { ...states, load }
}
