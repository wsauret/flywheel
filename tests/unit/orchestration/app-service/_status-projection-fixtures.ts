import type { StoredFact } from "../../../../src/infra/substrate/store/event-store-types.js"
import type { RuntimeUiPatch, RuntimeUiPatchInput } from "../../../../src/protocol/runtime/runtime-ui-protocol-types.js"
import type { StatusView } from "../../../../src/protocol/session/status-protocol-types.js"
import { createRuntimeUiPatchSequencer } from "../../../../src/orchestration/app-service/projections/runtime-ui-patch-sequencer.js"
import type { OpenReplyWaitView } from "../../../../src/orchestration/session/control/messaging/reply-waits.js"
import { outputCursor } from "../../../../src/protocol/transcript/output-protocol-types.js"
import type { SessionEntry, SessionStoreReader } from "../../../../src/orchestration/session-store/types.js"
import type { ChatSessionEntry } from "../../../helpers/session-entries.js"

export const flush = () => Bun.sleep(0)

/** Polls `condition` each millisecond, and fails after `limit` polls, so a
 *  wait for concurrent work neither guesses a fixed delay nor hangs. */
export async function until(what: string, condition: () => boolean, limit = 500): Promise<void> {
  for (let polls = 0; polls < limit; polls++) {
    if (condition()) return
    await Bun.sleep(1)
  }
  throw new Error(`Timed out waiting for ${what}`)
}

/** A runtime whose sessions no successor owes a continuation. */
export const NOTHING_OWED = { savingInterrupt: (): Promise<void> | undefined => undefined, awaitsContinuation: async () => false, recordedActiveMs: async () => 0, onStored: () => () => {}, handedOver: { commands: async () => [], liveCommands: () => undefined, onChange: () => () => {} }, replyWaits: { addressees: async () => [], onChange: () => () => {} }, processorHolds: { heldToolCallIds: () => [], onHoldsChanged: () => () => {} } }

/** Drives continuation and handover signals and counts continuation reads. */
export function owing(
  owed: ReadonlySet<string>,
  handedOver = new Map<string, StatusView["activeBackgroundCommands"]>(),
  storedWaits = new Map<string, readonly OpenReplyWaitView[]>(),
) {
  const stored = new Set<(facts: readonly StoredFact[]) => void>()
  const keptListeners = new Set<(sessionId: string) => void>()
  let reads = 0
  return {
    deps: {
      ...NOTHING_OWED,
      awaitsContinuation: async (sessionId: string) => { reads += 1; return owed.has(sessionId) },
      recordedActiveMs: async () => 4_000,
      onStored(listener: (facts: readonly StoredFact[]) => void) {
        stored.add(listener)
        return () => { stored.delete(listener) }
      },
      handedOver: {
        commands: async (sessionId: string) => handedOver.get(sessionId) ?? [],
        liveCommands: (sessionId: string) => handedOver.get(sessionId),
        onChange(listener: (sessionId: string) => void) {
          keptListeners.add(listener)
          return () => { keptListeners.delete(listener) }
        },
      },
      replyWaits: { ...NOTHING_OWED.replyWaits, addressees: async (sessionId: string) => storedWaits.get(sessionId) ?? [] },
    },
    handedOverChanged(sessionId: string): void {
      for (const listener of keptListeners) listener(sessionId)
    },
    reads: () => reads,
    store(sessionId: string): void {
      const fact: StoredFact = { id: `fact-${sessionId}`, position: 1, seq: 0, aggregateId: `session:${sessionId}`, sessionId, timestamp: 1, actor: "flywheel", type: "chat.entries.appended", version: 3, payload: {} }
      for (const listener of stored) listener([fact])
    },
  }
}

export function entry(overrides: Partial<ChatSessionEntry> = {}): ChatSessionEntry {
  return {
    kind: "chat",
    entryEpoch: 0,
    runner: null,
    conversationId: "conv-1",
    description: "Chat",
    outputBlocks: () => [],
    outputSequenceStart: 0,
    visibleMessageCountPrefix: 0,
    visibleMessageCountSuffix: 0,
    streamingToolText: {},
    tokens: 0,
    cost: 0,
    billedCost: 0,
    priceUnavailable: false,
    contextPercent: 0,
    streamingOutputChars: 0,
    contextPromptTokens: 0,
    startedAt: 100,
    streamPhase: null,
    runnerState: "idle",
    activityStartedAt: 100,
    streamingStartedAt: null,
    accumulatedActiveMs: 0,
    connectionState: "connected",
    compactionStartedAt: null,
    notices: [],
    activeSubagents: new Set(),
    waitingOnBackgroundWork: false,
    activeBackgroundCommands: [],
    awaitedWork: [],
    activeForegroundBashToolCallIds: [],
    ...overrides,
  }
}

interface SessionEntries { [sessionId: string]: SessionEntry }
export function store(initial: SessionEntries) {
  const entries = new Map(Object.entries(initial))
  const revisions = new Map(Object.keys(initial).map((id) => [id, 1]))
  const listeners = new Set<(changed: ReadonlySet<string> | undefined) => void>()
  const sessionStore: SessionStoreReader = {
    allIds: () => [...entries.keys()],
    get: (id: string) => entries.get(id),
    has: (id: string) => entries.has(id),
    isRunning: (id: string) => (entries.get(id)?.runner ?? null) !== null,
    revision: (id: string) => revisions.get(id) ?? 0,
    onChange(listener: (changed: ReadonlySet<string> | undefined) => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
  return {
    store: sessionStore,
    set(id: string, next: SessionEntry) {
      entries.set(id, next)
      revisions.set(id, (revisions.get(id) ?? 0) + 1)
      for (const listener of listeners) listener(undefined)
    },
    delete(id: string) {
      entries.delete(id)
      revisions.delete(id)
      for (const listener of listeners) listener(undefined)
    },
  }
}

export function sink() {
  const sequencer = createRuntimeUiPatchSequencer()
  const patches: RuntimeUiPatch[] = []
  return {
    patches,
    outputPosition: (sessionId: string) => sequencer.snapshotPosition({ kind: "cursor", cursor: outputCursor(sessionId) }),
    publish(input: RuntimeUiPatchInput): RuntimeUiPatch {
      const patch = sequencer.publish(input)
      patches.push(patch)
      return patch
    },
  }
}
