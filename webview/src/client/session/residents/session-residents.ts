import { createSignal } from "solid-js"
import type { RuntimeConnection } from "../../../../../src/protocol/client/runtime/connection.js"
import type { ResidentLanes } from "../../../../../src/protocol/client/session/residency.js"
import { backgroundIndexState, createBackgroundIndexReadings, type BackgroundIndexState, type HeldBackgroundIndex } from "../../../../../src/protocol/client/work/background-index.js"
import { createTranscriptStore, type TranscriptChange, type TranscriptStore } from "../../../../../src/protocol/client/chat/transcript/transcript-store.js"
import { createUnreadWatches, type UnreadWatch, type WatchReading } from "../../../../../src/protocol/client/chat/transcript/transcript-store-paging.js"
import { isNotableRejoin } from "../../../../../src/protocol/client/chat/transcript/transcript-reads.js"
import type { HydratedOutputBlockBody } from "../../../../../src/protocol/transcript/transcript-protocol-types.js"
import type { StretchNotice } from "../../../../../src/protocol/transcript/notice-rows.js"
import { CHAT_SLOT } from "./active-model.js"
import { createSessionModuleMonitors, type SessionModuleMonitors } from "../../domains/module-domain-views.js"
import { createSeatReading, type SeatReading } from "./session-seat.js"
import { createAuthMonitor, type AuthMonitor } from "../workspace/auth-monitor.js"
import type { createWebTranscript } from "./tool-runs.js"
import type { createTurnFolds } from "./turn-folds.js"
import type { HeldRoles } from "./session-roles.js"

/** How many recently shown sessions a web client keeps resident. */
export const WEB_RESIDENT_SESSIONS = 8
/** How many bytes of opened bodies the residents keep together. A body can
 *  be a whole file or an image, and each resident window already has its own
 *  block bound, so this bounds what eight windows of opened rows can hold. */
const RESIDENT_BODY_BYTES = 16 * 1024 * 1024

const measured = new WeakMap<HydratedOutputBlockBody, number>()
function bodyBytes(body: HydratedOutputBlockBody): number {
  let bytes = measured.get(body)
  if (bytes === undefined) {
    bytes = JSON.stringify(body).length
    measured.set(body, bytes)
  }
  return bytes
}
const residentBodyBytes = (resident: ResidentSession): number =>
  resident.transcript.mutationEvidence.heldBytes + Object.values(resident.transcript.view.bodies).reduce((total, body) => total + bodyBytes(body), 0)

/** Keeps the opened bodies of all residents, least recently used first,
 *  within the shared budget: the hidden resident used least recently drops
 *  all of its bodies first, until the rest fit. A shown session keeps its
 *  own. A row the person left open reads its body again when its session is
 *  shown. */
export function trimResidentBodies(residents: readonly ResidentSession[], shown: ReadonlySet<ResidentSession | undefined>): void {
  let total = residents.reduce((sum, resident) => sum + residentBodyBytes(resident), 0)
  for (const resident of residents) {
    if (total <= RESIDENT_BODY_BYTES) return
    const bytes = shown.has(resident) ? 0 : residentBodyBytes(resident)
    if (bytes === 0) continue
    total -= bytes
    resident.transcript.releaseBodies()
  }
}

/** What the page's surfaces leave in a resident session when the person
 *  leaves it, which they restore when the person returns. */
export interface SessionMemory {
  /** Live watch deliveries continue while the resident is hidden. */
  readonly watches?: WatchReading & { unread(): Iterable<UnreadWatch> }
  /** The marked command can be in a different window from the matched delivery. */
  watchHit?: StretchNotice
  reader?: import("../../../../../src/protocol/client/chat/transcript/transcript-view.js").TranscriptReader
  /** Group keys and inferred fold openness survive coordinate recovery and
   *  navigation while this session stays resident. */
  presentation?: {
    readonly transcript: ReturnType<typeof createWebTranscript>
    readonly turnFolds: ReturnType<typeof createTurnFolds>
  }
}

/** Everything a page keeps for one session it showed recently: the
 *  transcript window with its opened bodies, the background index, the workflow view, the seat, the session's module views, and what
 *  the surfaces left in it.
 *  Each reader follows its own cursor through the lanes the residency hands
 *  it, so a hidden session stays current on an unbroken lane and goes dormant
 *  when the lane breaks. A return shows all of it at once. */
export interface ResidentSession {
  readonly transcript: TranscriptStore
  /** The session's background index, followed from its first show
   *  (ARCH-PROTOCOL-069), so the background sheet opens on held rows. */
  readonly background: BackgroundIndexState
  /** Reads the index again now, without the wait of a failed read, as for Retry. */
  rereadBackground(): void
  readonly modules: SessionModuleMonitors
  readonly auth: AuthMonitor
  readonly seat: SeatReading
  readonly memory: SessionMemory
  /** Marks the session as shown or hidden. A hidden session's changes reach
   *  only the readers that every session needs, never the page's render. */
  show(shown: boolean): void
  dispose(): void
}

export interface ResidentSessionOptions {
  /** `reportDiagnostic` takes each transcript rejoin that failed or ran
   *  slow, so the runtime records it beside its own reads. */
  readonly connection: Pick<RuntimeConnection, "query" | "dispatch" | "watchOutput" | "reportDiagnostic">
  readonly lanes: ResidentLanes
  readonly sessionId: string
  /** The row the first read should include, or undefined for the live end. */
  readonly initialBlockIndex?: number | undefined
  readonly roles?: Pick<HeldRoles, "get" | "subscribe">
  /** The session was just created, so its transcript is empty. */
  readonly knownEmpty?: boolean
  /** Hears every transcript change, shown or hidden, so the page's local
   *  messages retire whichever session the runtime adopts them in. */
  readonly transcriptChanged: (change: TranscriptChange, store: TranscriptStore) => void
  /** Hears evidence residency changes, including in hidden sessions. */
  readonly evidenceChanged?: () => void
  /** Hears a change of a shown session's views. */
  readonly changed: () => void
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- diagnostic sink: callers pass any caught value or context record for logging
  readonly onDiagnostic?: (message: string, detail?: unknown) => void
}

export function createResidentSession(options: ResidentSessionOptions): ResidentSession {
  const { sessionId, lanes } = options
  const connection = { query: options.connection.query, dispatch: options.connection.dispatch, watchOutput: options.connection.watchOutput, subscribe: lanes.subscribe, onLane: lanes.onLane }
  const diagnostic = options.onDiagnostic === undefined ? {} : { onDiagnostic: options.onDiagnostic }
  let shown = false
  const changed = (): void => { if (shown) options.changed() }

  const [first, setFirst] = createSignal<UnreadWatch>()
  const { receive, seen, unread } = createUnreadWatches(setFirst)
  const memory: SessionMemory = { watches: { first, seen, unread } }
  const transcript = createTranscriptStore({
    initialBlockIndex: options.initialBlockIndex,
    onWatchLines: receive,
    connection, sessionId, reader: () => memory.reader, ...(options.knownEmpty === true ? { knownEmpty: true } : {}), ...diagnostic,
    onRejoin: (rejoin) => { if (isNotableRejoin(rejoin)) options.connection.reportDiagnostic({ kind: "transcript_rejoin", sessionId, ...rejoin }) },
  })
  const stopTranscript = transcript.onChange((change) => {
    options.transcriptChanged(change, transcript)
    changed()
  })
  const stopEvidence = transcript.mutationEvidence.onChange(() => {
    options.evidenceChanged?.()
    changed()
  })
  let background: HeldBackgroundIndex | undefined
  const backgroundReadings = createBackgroundIndexReadings({
    client: connection,
    admits: (id) => id === sessionId,
    views: {
      get: () => background,
      set: (_id, view) => { background = view },
      delete: () => { background = undefined },
      keys: () => background === undefined ? [] : [sessionId],
    },
    changed,
  })
  backgroundReadings.ensure([sessionId])
  const modules = createSessionModuleMonitors({ connection, sessionId, onChange: changed })
  const seat = createSeatReading({ connection, sessionId, slot: () => CHAT_SLOT, roles: options.roles, changed })
  const auth = createAuthMonitor({
    connection, scope: { kind: "session", sessionId },
    changed(source) {
      if (source === "patch") seat.invalidate()
      changed()
    },
  })
  return {
    transcript,
    get background() { return backgroundIndexState(background) },
    rereadBackground() {
      // A new read of the session would wait out the backoff of the one that failed.
      backgroundReadings.retire(sessionId)
      backgroundReadings.ensure([sessionId])
      changed()
    },
    modules,
    auth,
    seat,
    memory,
    show(next) {
      shown = next
      seat.show(next)
    },
    dispose() {
      shown = false
      stopTranscript()
      stopEvidence()
      transcript.dispose()
      backgroundReadings.dispose()
      modules.dispose()
      auth.dispose()
      seat.dispose()
    },
  }
}
