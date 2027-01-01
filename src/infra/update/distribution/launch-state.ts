/** The place a terminal hands to the build that replaces it.
 *
 *  When the account service starts speaking a protocol this terminal cannot
 *  speak, the terminal re-executes the build that serves (ARCH-RUNTIME-036). The
 *  predecessor writes what the person was looking at into two private files and
 *  names the first in the successor's environment (`LAUNCH_STATE_ENV`). That
 *  one holds the project in front alone, in the version that every earlier
 *  build reads. The one beside it holds every project. The successor reads the
 *  fullest one that is there once, deletes both, and restores the tabs of every
 *  project, the chat in front, and each project's drafts, expanded rows, and
 *  scroll places.
 *
 *  The two processes can run different builds, so each file is a versioned
 *  contract between releases, parsed strictly. A reader that meets a version
 *  or a shape it does not know starts plain and says why; it never guesses. */

import { randomUUID } from "node:crypto"
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { Schema } from "effect"

import { errorMessage } from "../../diagnostics/error-message.js"
import { Log } from "../../diagnostics/log.js"
import { isProcessAlive } from "../../platform/process-liveness.js"

const log = Log.create({ service: "launch-state" })

export const LAUNCH_STATE_VERSION = 4

const Paste = Schema.Struct({ start: Schema.Number, end: Schema.Number, text: Schema.String })
const Attachment = Schema.Struct({ marker: Schema.String, mediaType: Schema.String, data: Schema.String, name: Schema.optionalKey(Schema.String) })
const Draft = Schema.Struct({ text: Schema.String, pastes: Schema.Array(Paste), attachments: Schema.Array(Attachment), caret: Schema.Number })
const QuestionDraft = Schema.Struct({
  tab: Schema.Number,
  cursor: Schema.Number,
  answers: Schema.Array(Schema.Struct({ picked: Schema.Array(Schema.Number), freeformPicked: Schema.Boolean })),
  editorText: Schema.Array(Schema.Array(Schema.String)),
  /** An absent field means open, including for files from before 2026-12-16.
   *  Open forms still omit the field so older terminals can read their handoff.
   *  Compatibility: last written by v0.1.7. */
  collapsed: Schema.optionalKey(Schema.Boolean),
})
/** Following the live end, or held at a row: the block's absolute index in
 *  the session's output and the rows scrolled into it. The index is the
 *  runtime's own and the same in every client; a block's identity is not,
 *  because a block a client saw streaming carries its live id and a fresh
 *  read carries the durable one. Measured offsets are per process and never
 *  travel. */
const Scroll = Schema.Union([
  Schema.Struct({ tail: Schema.Literal(true) }),
  Schema.Struct({ blockIndex: Schema.Number, rowOffsetWithinBlock: Schema.Number }),
])
const Modal = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("none") }),
  Schema.Struct({ kind: Schema.Literal("sessions") }),
  Schema.Struct({ kind: Schema.Literal("child"), sessionId: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("module"), moduleId: Schema.String, route: Schema.Json }),
  /** A workflow agent's view, which a successor reopens over the
   *  workflow's full-size card. A `child` route of a workflow reopens the
   *  card alone. */
  Schema.Struct({ kind: Schema.Literal("theme") }),
])
/** One message the predecessor sent that the runtime had not answered, with
 *  the submission identity the successor sends it again under. */
const Unsent3 = Schema.Struct({
  sessionId: Schema.String,
  id: Schema.String,
  input: Schema.Struct({
    text: Schema.String,
    attachments: Schema.optionalKey(Schema.Array(Attachment)),
    invocation: Schema.optionalKey(Schema.Struct({ label: Schema.String, args: Schema.optionalKey(Schema.String) })),
    submissionIds: Schema.Array(Schema.String),
  }),
  timestamp: Schema.Number,
})
const Unsent = Schema.Struct({
  ...Unsent3.fields,
  /** Older messages are ordinary sends, never new assignments.
   *  Compatibility: last written by v0.1.7. */
  newAssignment: Schema.optionalKey(Schema.Literal(true)),
})
/** What one project restores beside its tabs. Every id in it is a chat of
 *  that project. */
const placeFields = {
  /** The chat in front, which only the project in front has. */
  foreground: Schema.NullOr(Schema.String),
  scroll: Schema.Record(Schema.String, Scroll),
  /** Per session, block identity to expanded. A tool row's identity is its
   *  tool use id, the same in every client. */
  disclosure: Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Boolean)),
  /** Composer drafts by session id, with the caret. */
  drafts: Schema.Record(Schema.String, Draft),
  /** Question forms by session id, then tool use id. */
  questionDrafts: Schema.Record(Schema.String, Schema.Record(Schema.String, QuestionDraft)),
  /** The messages on their way or waiting for the connection, which the
   *  successor shows queued and sends again on its first lane. Absent when no
   *  message waits. */
  outbox: Schema.optionalKey(Schema.Array(Unsent)),
}
const ProjectPlaceSchema = Schema.Struct({ project: Schema.String, ...placeFields })
const LaunchStateSchema = Schema.Struct({
  version: Schema.Literal(LAUNCH_STATE_VERSION),
  /** The project in front, which the successor opens first and which the
   *  modal belongs to. The name of a project's entry names it
   *  (ARCH-DIRECTORIES-004), and for a project on another machine the
   *  directory of the terminal's own state for it. */
  front: Schema.String,
  /** Every tab in order, with the title that it showed. A title is absent
   *  when the state comes from version 3. */
  tabs: Schema.Array(Schema.Struct({ project: Schema.String, sessionId: Schema.String, title: Schema.optionalKey(Schema.String) })),
  places: Schema.Array(ProjectPlaceSchema),
  modal: Modal,
})

export type LaunchState = typeof LaunchStateSchema.Type
export type LaunchProjectPlace = typeof ProjectPlaceSchema.Type
export type LaunchUnsent = typeof Unsent.Type

/** The state of a terminal that showed one project, which names it by its root.
 *  Compatibility: last written by v0.1.7. */
const LaunchState3Schema = Schema.Struct({
  version: Schema.Literal(3),
  projectRoot: Schema.String,
  ...placeFields,
  // The version 3 encoder must omit the marker or an older terminal refuses the file.
  outbox: Schema.optionalKey(Schema.Array(Unsent3)),
  tabs: Schema.Array(Schema.String),
  modal: Modal,
})

/** The project that a launch state has in front, by both of its names. */
export interface LaunchFront {
  /** Names the project in this version. */
  readonly id: string
  /** Names it in version 3. */
  readonly root: string
}

function fromVersion3({ version: _version, projectRoot: _projectRoot, tabs, modal, ...place }: typeof LaunchState3Schema.Type, project: string): LaunchState {
  return {
    version: LAUNCH_STATE_VERSION,
    front: project,
    tabs: tabs.map((sessionId) => ({ project, sessionId })),
    places: [{ project, ...place }],
    modal,
  }
}

/** The project in front alone. This build writes version 3 because a build up
 *  to v0.1.7 reads nothing else, and a lane can return to such a build by
 *  itself (PI-UPDATES-008). */
function toVersion3({ front, tabs, places, modal }: LaunchState, projectRoot: string): typeof LaunchState3Schema.Type {
  // A project that connects has no place until its view mounts.
  const { project: _project, ...place } = places.find(({ project }) => project === front)
    ?? { project: front, foreground: null, scroll: {}, disclosure: {}, drafts: {}, questionDrafts: {} }
  // v0.1.7 refuses the whole file for a form that names its fold, so a folded form opens there.
  const questionDrafts = Object.fromEntries(Object.entries(place.questionDrafts).map(([sessionId, forms]) =>
    [sessionId, Object.fromEntries(Object.entries(forms).map(([toolUseId, { collapsed: _collapsed, ...form }]) => [toolUseId, form]))]))
  return { version: 3, projectRoot, ...place, questionDrafts, tabs: tabs.flatMap(({ project, sessionId }) => project === front ? [sessionId] : []), modal }
}

/** The messages a project's place hands over unanswered, none when the field
 *  is absent. */
export function launchOutbox(place: LaunchProjectPlace): readonly LaunchUnsent[] {
  return place.outbox ?? []
}
export type LaunchScroll = typeof Scroll.Type
export type LaunchModalRoute = typeof Modal.Type

const decodeLaunchState = Schema.decodeUnknownSync(LaunchStateSchema, { onExcessProperty: "error" })
const decodeLaunchState3 = Schema.decodeUnknownSync(LaunchState3Schema, { onExcessProperty: "error" })
const encodeLaunchState3 = Schema.encodeSync(LaunchState3Schema)

/** The file of every project, beside the one that the environment names. */
const everyProjectPath = (path: string): string => `${path}.projects`
const EVERY_PROJECT_NAME = /^(launch-state-(\d+)-.+\.json)\.projects$/

/** Writes the state as two new owner-only files in `directory` and answers the
 *  path that the successor's environment names. The directory is the account
 *  service's private lane directory. `frontRoot` is the root of the project in front. */
export function writeLaunchState(directory: string, state: LaunchState, frontRoot: string): string {
  removeAbandonedLaunchStates(directory)
  const path = join(directory, `launch-state-${process.pid}-${randomUUID()}.json`)
  // First, because a sweep finds an abandoned pair by this file.
  writeFileSync(everyProjectPath(path), JSON.stringify(state), { mode: 0o600, flag: "wx" })
  writeFileSync(path, JSON.stringify(encodeLaunchState3(toVersion3(state, frontRoot))), { mode: 0o600, flag: "wx" })
  return path
}

/** Removes both files of the launch state at `path`. */
export function removeLaunchState(path: string): void {
  rmSync(path, { force: true })
  rmSync(everyProjectPath(path), { force: true })
}

/** Removes the launch states that no successor will take. A successor up to
 *  v0.1.7 deletes only the file that it reads, and the one beside it holds
 *  unsent messages. A writer that still runs can have a successor on its way.
 *  This process has none: its id is also the id of the terminals that it
 *  replaced, and what they left is abandoned. A failure is logged and never
 *  fails a handoff or a start. */
function removeAbandonedLaunchStates(directory: string): void {
  let removed = 0
  try {
    for (const file of readdirSync(directory)) {
      const [, name, writer] = EVERY_PROJECT_NAME.exec(file) ?? []
      if (name === undefined || Number(writer) !== process.pid && isProcessAlive(Number(writer))) continue
      removeLaunchState(join(directory, name))
      removed += 1
    }
  } catch (error) {
    log.debug("abandoned launch states could not be removed; the next launch state tries again", { directory, error: errorMessage(error) })
  }
  if (removed > 0) log.info("removed launch states that no successor took", { directory, removed })
}

export type TakenLaunchState =
  | { readonly kind: "restore"; readonly state: LaunchState }
  | { readonly kind: "plain"; readonly reason: string }

/** Reads and removes the predecessor's state: every project, or the project in
 *  front alone from a build that wrote only that. Refuses an unknown shape, and
 *  a state whose project in front is not `opens`, which this terminal opens. */
export function takeLaunchState(path: string, opens: LaunchFront): TakenLaunchState {
  const everyProject = everyProjectPath(path)
  let raw: string
  try {
    raw = readFileSync(existsSync(everyProject) ? everyProject : path, "utf8")
  } catch (error) {
    return { kind: "plain", reason: `the launch state could not be read: ${errorMessage(error)}` }
  } finally {
    removeLaunchState(path)
    removeAbandonedLaunchStates(dirname(path))
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    return { kind: "plain", reason: `the launch state is not JSON: ${errorMessage(error)}` }
  }
  // The version decides before the shape, so a newer writer is named as such
  // rather than reported as a malformed file.
  const version = typeof parsed === "object" && parsed !== null && "version" in parsed ? parsed.version : undefined
  if (version !== LAUNCH_STATE_VERSION && version !== 3) return { kind: "plain", reason: `the launch state has version ${String(version)}, and this build reads version ${LAUNCH_STATE_VERSION}` }
  let state: LaunchState
  try {
    if (version === 3) {
      const former = decodeLaunchState3(parsed)
      if (former.projectRoot !== opens.root) return otherFront(former.projectRoot, opens.root)
      state = fromVersion3(former, opens.id)
    } else state = decodeLaunchState(parsed)
  } catch (error) {
    return { kind: "plain", reason: `the launch state does not match version ${version}: ${errorMessage(error)}` }
  }
  return state.front === opens.id ? { kind: "restore", state } : otherFront(state.front, opens.id)
}

function otherFront(named: string, opened: string): TakenLaunchState {
  return { kind: "plain", reason: `the launch state names project ${named}, not ${opened}` }
}
