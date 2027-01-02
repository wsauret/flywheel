import type { ModuleId } from "../../../protocol/runtime/module-ids.js"

/** The single place that declares, for each durable fact family, who owns it
 *  and how long its rows stay reachable. `bun run lint:fact-retention` fails
 *  when a fact schema exists that this table does not classify, a non-retired
 *  declaration has no schema, or a module-owned family is defined outside its
 *  owner's fact home or carries none of the owner's declared
 *  prefixes, so a new family cannot be born without its author answering the
 *  two questions that decide whether it accumulates and who reads it.
 *
 *  The owner is `kernel` or a module id. A module's families live under its
 *  orchestration home (the workflows and learning modules define theirs in
 *  `src/workflows/`, the layer below orchestration) and carry the prefixes
 *  the module declares in its descriptor, so `bun run lint:module-locality`
 *  can fail a family literal that leaks past its owner. Kernel families that
 *  share a spelling with a module prefix (`workflow.tool_result.corrected` is
 *  the parent's tool timeline) stay kernel because the kernel writes them.
 *
 *  The policies, from ARCH-SUBSTRATE-024 and ARCH-SUBSTRATE-025:
 *
 *  - `history`: every row is consulted after it settles (a fold, a
 *    projection, a transcript, a diagnostic read). Rows live until their
 *    deleted chat is erased (ARCH-SUBSTRATE-050).
 *  - `replace-latest`: one live value per aggregate; only the newest row is
 *    reachable, and superseded rows are loss-free dead weight a prune drops
 *    (at write for snapshot families, at session close for workflow-view
 *    families).
 *  - `replace-latest-keyed`: one live value per `key` (a JSON path into the
 *    payload); the newest row per key is reachable.
 *  `flywheel events maintain --prune-superseded` drops the superseded rows of
 *  both replace policies that their owners did not prune.
 *  - `retired`: no producer writes the type anymore. Historical rows are
 *    dropped by `flywheel events maintain --prune-retired`, and the type must
 *    appear in `RETIRED_FACT_TYPES`.
 *
 *  `outlivesSession` marks a history family whose rows the erase of a deleted
 *  chat keeps: the deletion markers, which readers need to tell a deleted
 *  session from a damaged one, and the project's own journals, which a session
 *  only happened to write. A family without it is erased, and so is a type
 *  that this table does not know.
 *
 *  A checkpoint - state held only so an interrupted operation can finish -
 *  must not be declared here at all: it belongs in memory or in the
 *  `in_flight` companion table, never in the log. */
export type FactRetention =
  | { readonly policy: "history"; readonly outlivesSession?: true }
  | { readonly policy: "replace-latest" }
  | { readonly policy: "replace-latest-keyed"; readonly key: string }
  | { readonly policy: "retired" }

export type FactOwner = "kernel" | ModuleId

interface FactFamilyGroup {
  readonly owner: FactOwner
  readonly families: { readonly [type: string]: FactRetention }
}

const HISTORY: FactRetention = { policy: "history" }
const OUTLIVES_SESSION: FactRetention = { policy: "history", outlivesSession: true }
const REPLACE_LATEST: FactRetention = { policy: "replace-latest" }
const RETIRED: FactRetention = { policy: "retired" }

const FACT_FAMILY_GROUPS: readonly FactFamilyGroup[] = [
  { owner: "kernel", families: {
    // Account project registry: one current registration state per canonical root.
    "account.project.registration.updated": { policy: "replace-latest-keyed", key: "$.projectRoot" },

    // Agent input (questions): the request text survives into the terminal entry.
    "agent_input.requested": HISTORY,
    "agent_input.answered": HISTORY,
    "agent_input.cancelled": HISTORY,
    "agent_input.withdrawn": HISTORY,
    "agent_input.consumed": HISTORY,

    // A root chat's stop for the person and its next start (ARCH-SESSIONS-051): only the newest of each per session applies.
    "chat.turn.stopped": REPLACE_LATEST,
    "chat.turn.started": REPLACE_LATEST,
    // How far the person has read a root chat (ARCH-SESSIONS-052): only the newest per session applies.
    "chat.read.recorded": REPLACE_LATEST,
    // Who pays for a model in a root chat: only the newest of each model applies.
    "chat.model_payer.recorded": { policy: "replace-latest-keyed", key: "$.model" },

    // Conversation trees (ARCH-SESSIONS-047): append-only by design.
    "chat.tree.created": HISTORY,
    "chat.entries.appended": HISTORY,
    "chat.reasoning.reported": HISTORY,
    "chat.reasoning_effort.recorded": HISTORY,
    // Each move of a chat gives the paths of the calls after it their meaning (ARCH-DIRECTORIES-027).
    "chat.execution_directory.moved": HISTORY,
    "chat.tool_state.changed": HISTORY,
    // A correction of stored damage restates entries; the originals stay (ARCH-SUBSTRATE-048).
    "chat.entries.corrected": HISTORY,
    // Earlier intent and decisions remain inspectable after every revision.
    "conversation.checkpoint.updated": HISTORY,
    // Written once at a subagent's publication.
    "session.intent.inherited": HISTORY,
    // The model that a conversation picked for a setting that names none; only its newest pick applies.
    "conversation.role.picked": { policy: "replace-latest-keyed", key: "$.conversationId" },
    // The system prompt that a conversation fixed at its latest render; only the newest one applies (ARCH-CONTEXT-044).
    "conversation.prompt.fixed": { policy: "replace-latest-keyed", key: "$.conversationId" },

    // File mutations: publication evidence, read by diff views and the interrupted-turn summary.
    "file.changed": HISTORY,
    "file.artifact.recorded": HISTORY,
    "file.mutation.settled": HISTORY,
    "file.landing.recorded": HISTORY,
    // Preparations moved to the in_flight table; the schema stays readable for
    // stores written before that change.
    "file.mutation.prepared": HISTORY,

    // Session metadata: low-frequency revisions with transition-log semantics.
    "session.created": HISTORY,
    "session.deleted": OUTLIVES_SESSION,
    "session.forked": HISTORY,
    "session.lifecycle.changed": HISTORY,
    "session.label.updated": HISTORY,
    "session.chat_metadata.updated": HISTORY,
    "session.auth.profile.selected": HISTORY,
    "session.roles.snapshotted": HISTORY,
    "session.roles.updated": HISTORY,
    "session.roles.removed": HISTORY,
    "session.child.linked": HISTORY,
    "session.child.unlinked": HISTORY,
    "session.ownership.adopted": HISTORY,
    "workspace.facts.migrated": HISTORY,
    // One watermark per migration pass: how far it has looked, replaced each open.
    "workspace.facts.checked": { policy: "replace-latest-keyed", key: "$.migrationId" },
    // The kernel's one statement of how far every stored-fact pass has looked.
    "workspace.facts.settled": REPLACE_LATEST,

    // Runtime session facts: the tool timeline and turn ledger.
    "tool.input.completed": HISTORY,
    "tool.runtime_invocation.recorded": HISTORY,
    "tool.result.recorded": HISTORY,
    "workflow.tool_result.corrected": HISTORY,
    "workflow.tool_result.resumed": HISTORY,
    "tool.result.acknowledged": HISTORY,
    "tool.validation.failed": HISTORY,
    // What a forked chat's copy of a card states, written once at the fork (ARCH-SESSIONS-057).
    "tool.card.copied": HISTORY,
    // One settled output per tool call. Builds before 2026-09-22 also recorded
    // each running tail; readers fold only the newest row per call, so those
    // rows are dead weight `flywheel events maintain --prune-superseded` drops.
    "tool.execution_output.recorded": { policy: "replace-latest-keyed", key: "$.toolUseId" },
    // One row per background command: `running` until its `settled` row replaces it.
    "tool.background_command.recorded": { policy: "replace-latest-keyed", key: "$.toolUseId" },
    "model.turn.completed": HISTORY,
    "model.context.measured": HISTORY,
    // Request audit facts remain kernel: settlement writes them even when usage inspection is off.
    "model.usage.measured": HISTORY,
    "budget.invocation.recorded": HISTORY,
    "budget.process.started": HISTORY,
    "agent.error.observed": HISTORY,
    "agent.rate_limit.observed": HISTORY,

    // Replace-only cells in the log: one live value, superseded rows pruned.
    "session.duration.recorded": REPLACE_LATEST,
    // Disposable prefix cache retired by the shared background summary index.
    "session.stats.snapshotted": RETIRED,
    // Historical families removed from current schemas remain explicitly
    // classified so pruning and retention have one retirement authority.
    "span.started": RETIRED,
    "span.completed": RETIRED,
    "trace.finalized": RETIRED,
    "file.read": RETIRED,
    "chat.entry.provisional": RETIRED,
    "chat.provisionals.discarded": RETIRED,
    "context.application.recorded": RETIRED,
    "context.transformer.applied": RETIRED,
    "improvement.proposed": RETIRED,
    "improvement.vetted": RETIRED,
    "improvement.committed": RETIRED,
    "improvement.inspiration.recorded": RETIRED,
    "chat.follow_up_turn.completed": RETIRED,
    "file.reviewed": RETIRED,
    "file.mutation.recovery_warned": RETIRED,
    "session.execution_cwd.updated": RETIRED,
    // Marked a session whose workflow the conversion in v0.1.0 to v0.1.7 moved to a run.
    "session.representation.retired": RETIRED,
    "workflow.step.started": RETIRED,
    "workflow.worker_boundary.recorded": RETIRED,
    // Ended a stream of cumulative usage readings; every usage entry is a delta now.
    "budget.stream.completed": RETIRED,

    // Durable provider-request audit projections live for the session lifespan.
    "prompt.assembled": HISTORY,
    "tool_surface.selected": HISTORY,
    "model.requested": HISTORY,
    "model.image.requested": HISTORY,
    "model.request.dispatched": HISTORY,
    "model.response_received": HISTORY,
    "model.usage.recorded": HISTORY,
    "model.stream.summary.recorded": HISTORY,

    // Raw stream milestones and deltas remain bounded diagnostics only. The
    // retired subagent dispatch breadcrumbs stay here with the runner ledger;
    // their spellings live on as runtime event types.
    "model.stream.started": RETIRED,
    "model.stream.completed": RETIRED,
    "model.stream.event_observed": RETIRED,
    "model.assistant_message.recorded": RETIRED,
    "model.user_message.recorded": RETIRED,
    "agent.wait_placeholder.dropped": RETIRED,
    "agent.subagent.dispatched": RETIRED,
    "agent.subagent.queued": RETIRED,
    "agent.subagent_model.selected": RETIRED,
    "agent.workflow_link.published": RETIRED,
    "agent.waiting_on_subagents.recorded": RETIRED,
  } },

  { owner: "workflows", families: {
    "workflow.run.registered": HISTORY,
    "workflow.run.cut.updated": HISTORY,
    "workflow.run.settings.updated": HISTORY,
    "workflow.run.adopted": HISTORY,
    "workflow.run.deleted": OUTLIVES_SESSION,
    // Workflow VM control ledger (ARCH-WORKFLOWS-032): the raw XState oracle replays the
    // exact fact stream, attempt rows included.
    "attempt.started": HISTORY,
    "attempt.succeeded": HISTORY,
    "attempt.retry_inserted": HISTORY,
    "attempt.resume_cap_exceeded": HISTORY,
    "attempt.resume_recovered": HISTORY,
    "attempt.failed": HISTORY,
    "workflow.control.initialized": HISTORY,
    "workflow.control.recovered": HISTORY,
    "workflow.control.committed": HISTORY,
    "workflow.compiled": HISTORY,
    "workflow.completed": HISTORY,
    "workflow.failed": HISTORY,
    "workflow.aborted": HISTORY,
    "workflow.paused": HISTORY,
    "workflow.resumed": HISTORY,
    "workflow.reassessed": HISTORY,
    "workflow.definition_identity.migrated": HISTORY,
    "workflow.definition_identity.adopted": HISTORY,
    "group.expanded": HISTORY,
    "group.expansion_rejected": HISTORY,
    "group.settled": HISTORY,

    // Workflow context bundles, definitions, and handoffs.
    "context.accumulated": HISTORY,
    "context.input.seeded": HISTORY,
    "step_context.input.added": HISTORY,
    "definition.loaded": HISTORY,
    "definition.hash_recorded": HISTORY,
    "definition.drift_rejected": HISTORY,
    "handoff.written": HISTORY,
    "handoff.validated": HISTORY,

    // Workflow view: the queue rebuild folds the incremental families in full,
    // and the step-efficiency projection reads every resume-state row to map
    // each historical conversation to its step.
    "queue.created": HISTORY,
    "queue.deleted": HISTORY,
    "queue.mutated": HISTORY,
    "step.status.changed": HISTORY,
    "step.resume_state.recorded": HISTORY,

    // Replace-only cells in the log: one live value, superseded rows pruned.
    "queue.state.changed": REPLACE_LATEST,
    "queue.tree.changed": REPLACE_LATEST,
    // A reader folds the newest change of each node after the newest whole tree.
    "queue.tree.node.changed": { policy: "replace-latest-keyed", key: "$.node.id" },
    "step.resume_revert.recorded": { policy: "replace-latest-keyed", key: "$.attemptId" },

    // Families of workflow control and views from before v0.1.0.
    "attempt.blocked": RETIRED,
    "attempt.reverted": RETIRED,
    "attempt.insertion_rejected": RETIRED,
    "attempt.recovered": RETIRED,
    "for.expanded": RETIRED,
    "for.expansion_rejected": RETIRED,
    "follow_up.requested": RETIRED,
    "follow_up.succeeded": RETIRED,
    "follow_up.failed": RETIRED,
    "follow_up.transferred": RETIRED,
    "follow_up.resume_state.recorded": RETIRED,
    "queue.plan.changed": RETIRED,
  } },

  { owner: "learning", families: {
    // The history of the project's memories and skills, which project-wide readers fold after the writing chat is gone.
    "memory.written": OUTLIVES_SESSION,
    "memory.curation.proposed": OUTLIVES_SESSION,
    "skill.written": OUTLIVES_SESSION,
    "skill.loaded": OUTLIVES_SESSION,
    "skill.operation.transitioned": OUTLIVES_SESSION,
    "skill.recommendation.recorded": OUTLIVES_SESSION,
    "skill.review.completed": OUTLIVES_SESSION,
    "skill.cleanup.completed": OUTLIVES_SESSION,
    "skill.loads.snapshotted": REPLACE_LATEST,
  } },

  { owner: "papercuts", families: {
    // A disposal names the recorded fact of another session, so the backlog needs both after either session is gone.
    "papercut.recorded": OUTLIVES_SESSION,
    "papercut.disposed": OUTLIVES_SESSION,
  } },

  { owner: "persistent-mode", families: {
    // Earlier choices explain which mode applied to each request in the chat.
    "persistent.mode.changed": HISTORY,
  } },

  { owner: "cloud-agents", families: {
    // Written once at an agent's launch. Each restart and Resume reads it.
    "cloud_machine.placed": HISTORY,
  } },

  { owner: "triggers", families: {
    "trigger.watch.changed": { policy: "replace-latest-keyed", key: "$.id" },
  } },

  { owner: "project-notifications", families: {
    // Episodes keep their disposal record.
    "project.notification.raised": HISTORY,
    "project.notification.dismissed": HISTORY,
    "project.notification.resolved": HISTORY,
  } },

  { owner: "experiments", families: {
    // Experiment worktree, mode, configuration, baseline, proxy, run, and continuation history.
    "experiment.mode.changed": HISTORY,
    "experiment.initialized": HISTORY,
    "experiment.baseline.measured": HISTORY,
    "experiment.proxy.measured": HISTORY,
    "experiment.run.recorded": HISTORY,
    "experiment.resumed": HISTORY,
    "experiment.worktree.created": HISTORY,
  } },

  { owner: "catch-up", families: {
    // Only the newest of each per session applies: when the person left, and what stands for their absence since.
    "catch_up.left": REPLACE_LATEST,
    "catch_up.written": REPLACE_LATEST,
    "catch_up.declined": REPLACE_LATEST,
    "catch_up.dismissed": REPLACE_LATEST,
  } },
  { owner: "review", families: {
    "review.source.recorded": HISTORY,
    "review.warning.recorded": HISTORY,
    "review.filled": HISTORY,
    "review.checkout.unclaimed": HISTORY,
    "review.commits.unclaimed": HISTORY,
    "review.finished": HISTORY,
    "review.comment.added": HISTORY,
    "review.comment.edited": HISTORY,
    "review.comment.removed": HISTORY,
    "review.comment.resolved": HISTORY,
    "review.sent": HISTORY,
  } },

  { owner: "subagents", families: {
    // Subagent runs: launch inputs fold into the terminal entry.
    "child_run.created": HISTORY,
    "child_run.ownership.recovered": RETIRED,
    "subagent.prompted": HISTORY,
    "subagent.completed": HISTORY,
    "subagent.interrupted": HISTORY,
    "subagent.paused": HISTORY,
    "subagent.resumed": HISTORY,
    "subagent.canceled": HISTORY,
  } },
]

/** The retired versions of each fact family. When a project opens, a chat
 *  that holds a row in one of them is deleted with its subagents and
 *  workflows, before any reader runs (ARCH-SUBSTRATE-052), so no reader has to
 *  know the version. A change that removes the reader of a version adds the
 *  version here in the same unit, unless it converts the rows at that open
 *  (ARCH-SUBSTRATE-051) or every chat that can hold the version also holds a
 *  listed one. Each added family makes the first open of a large store read
 *  all its rows. The list only grows: a store of any age can still
 *  open. */
const RETIRED_FACT_VERSIONS = {
  // Every chat that a release before v0.1.0 (2026-10-20) created.
  "session.created": [1, 2, 3, 4, 5],
  // Every chat with a model request that a release before v0.1.2 (2026-10-31) made.
  "model.usage.measured": [1, 2, 3, 4, 5],
} satisfies { readonly [type: string]: readonly number[] }

export function retiredFactVersions(): ReadonlyArray<readonly [string, readonly number[]]> {
  return Object.entries(RETIRED_FACT_VERSIONS)
}

const RETIRED_FACT_VERSION_KEYS: ReadonlySet<string> = new Set(retiredFactVersions().flatMap(([type, versions]) => versions.map((version) => `${type}@${version}`)))

/** Whether a row that does not read is one that the deletion of old chats
 *  accounts for. Such a row is not damage, so a reader that passes over it
 *  reports nothing. */
export function isRetiredFactVersion(type: string, version: number): boolean {
  return RETIRED_FACT_VERSION_KEYS.has(`${type}@${version}`)
}

interface FactFamily {
  readonly owner: FactOwner
  readonly retention: FactRetention
}

function indexFactFamilies(groups: readonly FactFamilyGroup[]): ReadonlyMap<string, FactFamily> {
  const families = new Map<string, FactFamily>()
  for (const group of groups) {
    for (const [type, retention] of Object.entries(group.families)) {
      const claimed = families.get(type)
      if (claimed) throw new Error(`Fact family ${type} is owned by both ${claimed.owner} and ${group.owner}`)
      families.set(type, { owner: group.owner, retention })
    }
  }
  return families
}

const FACT_FAMILIES = indexFactFamilies(FACT_FAMILY_GROUPS)

export function factRetention(type: string): FactRetention | undefined {
  return FACT_FAMILIES.get(type)?.retention
}

export function factOwner(type: string): FactOwner | undefined {
  return FACT_FAMILIES.get(type)?.owner
}

export function declaredFactRetentionTypes(): readonly string[] {
  return [...FACT_FAMILIES.keys()]
}

/** The families whose rows stay when their deleted session is erased. */
export function factTypesOutlivingSession(): readonly string[] {
  return [...FACT_FAMILIES.entries()].flatMap(([type, { retention }]) => retention.policy === "history" && retention.outlivesSession ? [type] : [])
}

export function declaredRetiredFactTypes(): readonly string[] {
  return [...FACT_FAMILIES.entries()].filter(([, family]) => family.retention.policy === "retired").map(([type]) => type)
}
