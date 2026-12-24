import { Schema } from "effect"
import { InFlightSwapConflictError } from "../../../infra/substrate/store/event-store-types.js"
import type { AsyncEventStateReadSurface, InFlightPayload, InFlightWrite } from "../../../infra/substrate/store/event-store-types.js"
import type { UsageAuthority } from "../../../infra/providers/llm/usage/usage-authority.js"
import { RequestPurposeSchema, type RequestPurpose } from "../../../infra/providers/llm/usage/request-purpose.js"
import { decodeUsageEntry, UsageEntrySchema, type UsageEntry } from "../../../infra/providers/llm/usage/usage-entry.js"
import { Log } from "../../../infra/diagnostics/log.js"
import { coalesceRepeats } from "../../../infra/diagnostics/repeat-coalescer.js"
import { ProviderRequestIdentitySchema } from "../runtime-facts/provider-request-audit-types.js"
import type { SessionFactWriter } from "../persistence/session-fact-writer.js"
import { durableOwnerId, type DurableOwner } from "../../../infra/substrate/facts/durable-owner.js"

export const USAGE_SETTLEMENT_IN_FLIGHT_KIND = "usage.settlement"

const log = Log.create({ service: "usage-settlement" })

/** A cell that does not decode stays in place and is read again on every recovery, so its warning records once per
 *  window with a count. */
const unreadable = coalesceRepeats<{ readonly ownerId: string; readonly attemptId: string }>({
  windowMs: 60_000,
  first: (_key, cell) => log.warn("unreadable usage settlement left in place; its usage is not counted", cell),
  repeated: (_key, repeats) => log.warn("unreadable usage settlement left in place; its usage is not counted", { ...repeats.events[0], repeats: repeats.count, windowMs: repeats.windowMs }),
})

const PositiveInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
const NonEmptyString = Schema.String.check(Schema.isMinLength(1))

const UsageSettlementDraftSchema = Schema.Struct({
  entry: UsageEntrySchema,
  budgetStreamId: NonEmptyString,
  requestId: NonEmptyString,
  identity: ProviderRequestIdentitySchema,
  turn: PositiveInt,
  /** The attempt of an agent of a workflow that made the request. */
  workflowAttemptId: Schema.optionalKey(NonEmptyString),
  parentToolUseId: Schema.optionalKey(NonEmptyString),
  requestPurpose: Schema.optionalKey(RequestPurposeSchema),
})

/** One attempt's settlement record: the entry it settles as, with the request identity its session facts need. */
export type UsageSettlementDraft = typeof UsageSettlementDraftSchema.Type

const decodeDraftFields = Schema.decodeUnknownSync(UsageSettlementDraftSchema, { onExcessProperty: "error" })
/** Reads a settlement cell without settling or charging it. Throws on unreadable evidence. */
function decodeUsageSettlementDraft(value: unknown): UsageSettlementDraft {
  const draft = decodeDraftFields(value)
  return { ...draft, entry: decodeUsageEntry(draft.entry) }
}

type UsageSettlementRetirement = Extract<InFlightWrite, { readonly op: "drop" }>

export interface UsageAuthorityGeneration {
  readonly profileId: string
  readonly authorityIncarnation: string
}

export interface UsageSettlementAuthorityLease extends UsageAuthorityGeneration {
  /** Resolves once the ledger has committed the entry, and rejects when it did not. */
  append(entry: UsageEntry): Promise<ReturnType<UsageAuthority["append"]>>
  release(): Promise<void>
}

interface UsageSettlementReader {
  readonly readInFlight: AsyncEventStateReadSurface["readInFlight"]
}

interface UsageSettlementOptions {
  putInFlight(kind: string, key: string, payload: InFlightPayload): Promise<void>
  retire(retirement: UsageSettlementRetirement): Promise<void>
  acquireAuthority(profileId: string): Promise<UsageSettlementAuthorityLease>
  /** Atomically publishes idempotent session facts and the supplied retirement. */
  publish(draft: UsageSettlementDraft, retirement: UsageSettlementRetirement): Promise<{ readonly kind: "published" | "duplicate" }>
}

export interface UsageSettlement {
  /** Persists the attempt's unmeasured record, with its serving attribution, before the provider wire attempt starts. */
  begin(draft: UsageSettlementDraft): Promise<void>
  /** Replaces the attempt's record with a measured one after the provider reports usage. */
  checkpoint(draft: UsageSettlementDraft): Promise<void>
  /** Settles the latest record of an attempt. An attempt the provider did not serve, which is still unmeasured,
   *  retires with no record. Missing records are a no-op. */
  settle(attemptId: string, outcome: { readonly served: boolean }): Promise<void>
  /** Resumes an already durable record without rerunning provider work. Skips an attempt that is still running in
   *  this process. */
  recover(draft: UsageSettlementDraft): Promise<void>
}

interface SessionUsageSettlementOptions {
  readonly owner: DurableOwner
  readonly reader: UsageSettlementReader
  readonly writer: SessionFactWriter
  readonly acquireAuthority: (profileId: string) => Promise<UsageSettlementAuthorityLease>
  readonly onCommitted?: (entry: UsageSettlementDraft["entry"]) => void
}

function recordedTokens(entry: UsageSettlementDraft["entry"]) {
  if (entry.coverage === "unmeasured") {
    return { inputTokens: null, outputTokens: null, cacheReadInputTokens: null, cacheCreationInputTokens: null, reasoningTokens: null, promptTokens: null }
  }
  const { input, output, cacheRead, cacheWrite, reasoning } = entry.tokens
  return {
    inputTokens: input,
    outputTokens: output,
    cacheReadInputTokens: cacheRead,
    cacheCreationInputTokens: cacheWrite,
    reasoningTokens: reasoning,
    promptTokens: cacheRead === null ? null : input + cacheRead + cacheWrite,
  }
}

/** Creates the session-backed settlement saga and publishes audit and budget facts in one atomic batch. */
export function createSessionUsageSettlement(options: SessionUsageSettlementOptions): UsageSettlement {
  return createUsageSettlement({
    putInFlight: (kind, key, payload) => options.writer.putInFlight(kind, key, payload),
    retire: (retirement) => options.writer.dropInFlight(retirement.kind, retirement.key),
    acquireAuthority: options.acquireAuthority,
    publish: async (draft, retirement) => {
      const cell = (await options.reader.readInFlight(durableOwnerId(options.owner), retirement.kind, retirement.key))
        .find((record) => record.key === retirement.key)
      if (!cell) return { kind: "duplicate" }
      const guardedRetirement: InFlightWrite = {
        op: "swap",
        kind: retirement.kind,
        key: retirement.key,
        expectedRaw: cell.raw,
        payload: null,
      }
      try {
        await options.writer.transaction(() => {
          const { entry } = draft
          void options.writer.record({
            type: "model.usage.recorded",
            version: 5,
            actor: "provider",
            payload: {
              requestId: draft.requestId,
              attemptId: entry.attemptId,
              identity: draft.identity,
              turn: draft.turn,
              ...(draft.workflowAttemptId ? { workflowAttemptId: draft.workflowAttemptId } : {}),
              ...(draft.parentToolUseId ? { parentToolUseId: draft.parentToolUseId } : {}),
              coverage: entry.coverage,
              ...recordedTokens(entry),
            },
          })
          void options.writer.record({
            type: "model.usage.measured",
            version: 6,
            actor: "provider",
            payload: {
              ...entry,
              ...(draft.parentToolUseId ? { parentToolUseId: draft.parentToolUseId } : {}),
              budgetStreamId: draft.budgetStreamId,
              ...(draft.requestPurpose ? { requestPurpose: draft.requestPurpose } : {}),
            },
          }, undefined, [guardedRetirement])
        })
      } catch (error) {
        if (error instanceof InFlightSwapConflictError) return { kind: "duplicate" }
        throw error
      }
      options.onCommitted?.(draft.entry)
      return { kind: "published" }
    },
  })
}

/** Settles a profile-backed request that has no durable session.
 *
 * The profile Usage ledger remains authoritative and the caller receives the
 * committed entry for local totals. Process interruption can lose an unsettled
 * request because no session exists to own a recoverable checkpoint. */
export function createProcessUsageSettlement(options: {
  readonly acquireAuthority: (profileId: string) => Promise<UsageSettlementAuthorityLease>
  readonly onCommitted: (entry: UsageSettlementDraft["entry"], requestPurpose: RequestPurpose | undefined) => void
}): UsageSettlement {
  return createUsageSettlement({
    putInFlight: () => Promise.resolve(),
    retire: () => Promise.resolve(),
    acquireAuthority: options.acquireAuthority,
    publish: (draft) => {
      options.onCommitted(draft.entry, draft.requestPurpose)
      return Promise.resolve({ kind: "published" })
    },
  })
}

/** Replays all interrupted settlements for this session before new provider work starts. An unreadable cell stays in
 *  place with a warning, because a throw would refuse every later write to its session (ARCH-SUBSTRATE-013). */
export async function recoverSessionUsageSettlements(options: SessionUsageSettlementOptions, settlement: UsageSettlement): Promise<void> {
  // A cell of an attempt that is live at any time during this recovery belongs to that attempt, which can settle while
  // recovery awaits an earlier cell and so leave the read payload stale. Every other cell is current: a live settle
  // leaves `liveAttempts` only after its cell is retired.
  const excluded = new Set(liveAttempts)
  recoveryExclusions.add(excluded)
  const ownerId = durableOwnerId(options.owner)
  try {
    for (const { key, payload } of await options.reader.readInFlight(ownerId, USAGE_SETTLEMENT_IN_FLIGHT_KIND)) {
      if (excluded.has(key)) continue
      let draft: UsageSettlementDraft
      try {
        draft = decodeUsageSettlementDraft(payload)
      } catch {
        unreadable.observe(`${ownerId}:${key}`, { ownerId, attemptId: key })
        continue
      }
      await settlement.recover(draft)
    }
  } finally {
    recoveryExclusions.delete(excluded)
  }
}

/** The attempts whose provider work runs in this process. One resident account service owns serving, so a live
 *  attempt and a recovery that reads its cell run in one process. A side question settles under its parent's owner,
 *  whose next run recovers while the question can still be live. */
const liveAttempts = new Set<string>()
/** For each running session recovery, the attempts it leaves to their live owner: every attempt live at its start or
 *  begun since. */
const recoveryExclusions = new Set<Set<string>>()

/** Whether the attempt's provider work still runs in this process, so its settlement cell is a request in progress. */
export function isUsageAttemptLive(attemptId: string): boolean {
  return liveAttempts.has(attemptId)
}

/** Owns the record-before-act saga from one provider attempt to its exact profile ledger and atomic session publication. */
function createUsageSettlement(options: UsageSettlementOptions): UsageSettlement {
  const drafts = new Map<string, UsageSettlementDraft>()
  const retirement = (attemptId: string): UsageSettlementRetirement => ({ op: "drop", kind: USAGE_SETTLEMENT_IN_FLIGHT_KIND, key: attemptId })

  const appendAndPublish = async (draft: UsageSettlementDraft): Promise<void> => {
    const lease = await options.acquireAuthority(draft.entry.profileId)
    try {
      if (lease.profileId !== draft.entry.profileId) {
        throw new Error(`Usage authority profile mismatch: expected ${draft.entry.profileId}, received ${lease.profileId}`)
      }
      // The ledger commits first (ARCH-PROVIDERS-056): a refused append publishes nothing and keeps the record for recovery.
      await lease.append(draft.entry)
      await options.publish(draft, retirement(draft.entry.attemptId))
    } finally {
      await lease.release()
    }
  }

  const record = async (value: UsageSettlementDraft): Promise<void> => {
    const draft = decodeUsageSettlementDraft(value)
    await options.putInFlight(USAGE_SETTLEMENT_IN_FLIGHT_KIND, draft.entry.attemptId, draft)
    drafts.set(draft.entry.attemptId, draft)
  }

  return {
    async begin(value): Promise<void> {
      liveAttempts.add(value.entry.attemptId)
      for (const excluded of recoveryExclusions) excluded.add(value.entry.attemptId)
      await record(value)
    },
    checkpoint: record,
    async settle(attemptId, { served }): Promise<void> {
      const draft = drafts.get(attemptId)
      try {
        if (draft === undefined) return
        // Nothing was served: the provider refused the request or the connection failed before a response.
        if (!served && draft.entry.coverage === "unmeasured") await options.retire(retirement(attemptId))
        else await appendAndPublish(draft)
        drafts.delete(attemptId)
      } finally {
        liveAttempts.delete(attemptId)
      }
    },
    async recover(draft): Promise<void> {
      if (!liveAttempts.has(draft.entry.attemptId)) await appendAndPublish(draft)
    },
  }
}
