import { describe, expect, it } from "bun:test"
import { Schema } from "effect"
import { WorkflowProposalEventV4Schema } from "../../../../src/workflows/control-facts/historical-codecs.js"
import { replayWorkflowControl } from "../../../../src/workflows/vm/recovery/fact-fold.js"
import { parseWorkflowSessionFact } from "../../../../src/workflows/vm/facts/session-facts.js"
import { replayDecodedWorkflow, transitionDecodedWorkflow } from "../../../../src/workflows/vm/control/transition.js"
import type { CommittedWorkflowControl } from "../../../../src/workflows/control-facts/committed-control.js"
import type { DecodedWorkflowProposalEvent } from "../../../../src/workflows/control-facts/events.js"
import { createMemoryStore, initialFacts, recordHistoricalFollowUp, recordProposal, testHost } from "./host-test-support.js"

const transferDestination = {
  parentSessionId: "parent-session",
  parentConversationId: "parent-conversation",
  inputEntryId: "parent-input",
  turnEndEntryId: "parent-turn-end",
} as const

const queuedMappings = [
  { sourceKey: "queued:first", destinationEntryId: "parent-queued-first" },
  { sourceKey: "queued:second", destinationEntryId: "parent-queued-second" },
] as const

type FollowUpTransfer = Extract<DecodedWorkflowProposalEvent, { type: "FOLLOW_UP_TRANSFERRED" }>

/** The facts of a transfer of the pending follow-up of `control`, as the
 *  conversion in v0.1.0 to v0.1.7 recorded them, and the control they commit. */
function recordedTransfer(control: CommittedWorkflowControl, input: Omit<FollowUpTransfer, "type">) {
  const { command, state } = transitionDecodedWorkflow(replayDecodedWorkflow(control), { type: "FOLLOW_UP_TRANSFERRED", ...input })
  if (command.kind !== "commit" || !state.context.pending) throw new Error("Expected a follow-up transfer to commit")
  return { facts: command.proposal.facts, control: state.context.pending.proposedCommitted }
}

async function completedFollowUp() {
  const store = createMemoryStore(initialFacts())
  const host = testHost(store, {
    attemptRunner: {
      run: async (input, active) => ({
        kind: "success", attemptId: input.attemptId, conversationId: active.conversationId,
        handoff: { summary: "done" }, reassessment: null,
      }),
    },
  })
  try {
    expect((await host.run()).kind).toBe("completed")
  } finally {
    await host.dispose()
  }
  await recordHistoricalFollowUp(store, { identity: { kind: "identified", inputID: "previous" }, input: { text: "previous request" } }, { settled: true })
  return store
}

describe("workflow VM host historical follow-up", () => {
  it("does not rerun a completed follow-up after a recorded abort and operator resume", async () => {
    const store = await completedFollowUp()
    const completed = replayWorkflowControl(store.events)
    expect(completed.followUp?.pendingInput).toBeNull()
    await recordProposal(store, { type: "ABORT", reason: "close completed follow-up" })
    const start = store.events.length
    const resumed = testHost(store, { startMode: "operator_resume" })
    try {
      expect((await resumed.run()).kind).toBe("completed")
      const after = replayWorkflowControl(store.events)
      expect(after.followUp).toEqual(completed.followUp)
      expect(after.attempts).toEqual(completed.attempts)
      expect(store.events.slice(start).filter(({ type }) => type.startsWith("follow_up."))).toHaveLength(0)
    } finally {
      await resumed.dispose()
    }
  })

  // v0.0.12 wrote every commit at version 4, and a candidate build before
  // 2026-10-03 wrote every commit at version 5. Both encode the same events as
  // version 6 with the inert outcome evidence and a version 1 success fact.
  it("commits every current event at version 15 and every recorded follow-up run at version 13, and replays the same history encoded at versions 4 and 5", async () => {
    const store = await completedFollowUp()
    await recordHistoricalFollowUp(
      store,
      { identity: { kind: "identified", inputID: "pending" }, input: { text: "pending" } },
      { pausedReason: "operator stopped pending follow-up" },
    )
    const committed = store.events.filter((fact) => fact.type === "workflow.control.committed")
    expect(committed.length).toBeGreaterThan(3)
    expect(new Set(committed.map((fact) => fact.version))).toEqual(new Set([13, 15]))
    expect(committed.some((fact) => fact.payload.event !== null && typeof fact.payload.event === "object" && "type" in fact.payload.event && fact.payload.event.type === "ATTEMPT_SUCCEEDED")).toBe(true)
    for (const version of [4, 5]) {
      const earlier = store.events.map((fact) => {
        if (fact.type === "attempt.succeeded") return { ...fact, version: 1, payload: { ...fact.payload, evidence: [] } }
        if (fact.type !== "workflow.control.committed") return fact
        const event: unknown = fact.payload.event
        const encoded = event !== null && typeof event === "object" && "type" in event && event.type === "ATTEMPT_SUCCEEDED" && "outcome" in event && event.outcome !== null && typeof event.outcome === "object"
          ? { ...event, outcome: { ...event.outcome, evidence: [] } }
          : event
        return { ...fact, version, payload: { ...fact.payload, event: encoded } }
      })
      expect(earlier.some((fact) => fact.type === "attempt.succeeded" && fact.version === 1)).toBe(true)
      expect(replayWorkflowControl(earlier)).toEqual(replayWorkflowControl(store.events))
    }
  })

  // A version 4 commit stays readable by v0.0.12 only while the union it
  // encodes is the one v0.0.12 declares. The pin is the sha256 of the JSON
  // Schema document of v0.0.12's `WorkflowProposalEventSchema`, made with
  // this repository's Effect from `git archive v0.0.12 src`. An Effect
  // upgrade can change the document: regenerate the pin from that source
  // then, never from this tree.
  it("keeps the version 4 event union identical to the one v0.0.12 reads", () => {
    const document = JSON.stringify(Schema.toJsonSchemaDocument(WorkflowProposalEventV4Schema))
    expect(new Bun.CryptoHasher("sha256").update(document).digest("hex")).toBe("039ec9fb3bd44aefeefa76111316531e0a764b49494d8c366b5e37f92e0b66d3")
  })

  it.each(["follow_up", "paused"] as const)("refuses to run pending %s input and leaves it intact, and replays its recorded transfer to the parent chat", async (status) => {
    const store = await completedFollowUp()
    await recordHistoricalFollowUp(store, {
      identity: { kind: "identified", inputID: "pending-transfer" },
      input: { text: "Move this accepted input" },
    }, status === "paused" ? { pausedReason: "migration transfer" } : {})

    const before = replayWorkflowControl(store.events)
    expect(before.status).toBe(status)
    const start = store.events.length
    let workers = 0
    const resumed = testHost(store, {
      startMode: "operator_resume",
      attemptRunner: { run: async () => { workers += 1; throw new Error("must not run") } },
    })
    try {
      const result = await resumed.run()
      expect(result).toMatchObject({ kind: "failed", failure: { kind: "follow_up", conversationId: "conversation-1" } })
      if (result.kind === "failed") expect(result.failure.message).toContain("parent chat")
      expect(workers).toBe(0)
      // The refusal comes before any commit, so a refused Resume of paused
      // control leaves the row paused and resumable, not completed.
      expect(store.events.slice(start)).toEqual([])
      expect(replayWorkflowControl(store.events)).toEqual(before)
    } finally {
      await resumed.dispose()
    }

    const beforeFollowUp = before.followUp
    if (!beforeFollowUp) throw new Error("Expected pending follow-up control")
    const source = {
      conversationId: "conversation-1",
      requestSequence: 2,
      identity: { kind: "identified", inputID: "pending-transfer" },
    } as const
    const transfer = recordedTransfer(before, { source, destination: transferDestination, queuedMappings })
    expect(transfer.facts.map(({ type, version }) => [type, version])).toEqual([
      ["follow_up.transferred", 1],
      ["workflow.control.committed", 15],
    ])
    expect(parseWorkflowSessionFact(transfer.facts[0])).toEqual({
      type: "follow_up.transferred",
      version: 1,
      actor: "flywheel",
      payload: { source, destination: transferDestination, queuedMappings },
    })
    expect(transfer.control).toEqual({
      ...before,
      status: "completed",
      followUp: { ...beforeFollowUp, pendingInput: null },
      aggregateSeq: before.aggregateSeq + 2,
    })

    const historicalFacts = store.events.map(({ type, version, actor, payload }) => ({ type, version, actor, payload }))
    const replayed = replayWorkflowControl([...historicalFacts, ...transfer.facts])
    expect(replayed).toEqual(transfer.control)
    expect(replayed.attempts).toEqual(before.attempts)
    expect(replayed.followUp).toEqual({
      conversationId: "conversation-1",
      requestSequence: 2,
      identity: { kind: "identified", inputID: "pending-transfer" },
      pendingInput: null,
    })
  })

  it("rejects a mismatched source identity and a repeated transfer", async () => {
    const store = await completedFollowUp()
    await recordHistoricalFollowUp(store, {
      identity: { kind: "identified", inputID: "pending-transfer" },
      input: { text: "Move this accepted input" },
    })
    const before = replayWorkflowControl(store.events)
    const input = {
      source: {
        conversationId: "conversation-1",
        requestSequence: 2,
        identity: { kind: "identified", inputID: "pending-transfer" },
      },
      destination: transferDestination,
      queuedMappings,
    } as const

    for (const source of [
      { ...input.source, conversationId: "other-conversation" },
      { ...input.source, requestSequence: 1 },
      { ...input.source, identity: { kind: "identified" as const, inputID: "other-input" } },
    ]) {
      expect(() => recordedTransfer(before, { ...input, source })).toThrow("source does not match")
    }

    const transferred = recordedTransfer(before, input)
    expect(transitionDecodedWorkflow(replayDecodedWorkflow(transferred.control), { type: "FOLLOW_UP_TRANSFERRED", ...input }).command.kind).not.toBe("commit")
    const committed = transferred.facts.at(-1)
    if (!committed || committed.type !== "workflow.control.committed") throw new Error("Expected terminal workflow control fact")
    expect(() => parseWorkflowSessionFact({ ...committed, version: 4 })).toThrow()
    expect(() => parseWorkflowSessionFact({
      ...transferred.facts[0],
      payload: { ...input, type: undefined },
    })).toThrow()
  })

  it("replays a historical pending request followed by its transfer", async () => {
    const store = await completedFollowUp()
    const completed = replayWorkflowControl(store.events)
    const requested = transitionDecodedWorkflow(replayDecodedWorkflow(completed), {
      type: "FOLLOW_UP_REQUESTED",
      input: { text: "Historical accepted input" },
      identity: { kind: "historical" },
      conversationId: "conversation-1",
      requestSequence: 2,
    }, 2)
    if (requested.command.kind !== "commit") throw new Error("Expected historical follow-up proposal")
    expect(requested.command.proposal.facts.map(({ type, version }) => [type, version])).toEqual([
      ["follow_up.requested", 1],
      ["workflow.control.committed", 2],
    ])
    const facts = [
      ...store.events.map(({ type, version, actor, payload }) => ({ type, version, actor, payload })),
      ...requested.command.proposal.facts,
    ]
    const before = replayWorkflowControl(facts)
    const transfer = recordedTransfer(before, {
      source: {
        conversationId: "conversation-1",
        requestSequence: 2,
        identity: { kind: "historical" },
      },
      destination: transferDestination,
      queuedMappings,
    })
    const replayed = replayWorkflowControl([...facts, ...transfer.facts])

    expect(replayed.status).toBe("completed")
    expect(replayed.followUp).toEqual({
      conversationId: "conversation-1",
      requestSequence: 2,
      identity: { kind: "historical" },
      pendingInput: null,
    })
    expect(replayed.attempts).toEqual(before.attempts)
  })
})
