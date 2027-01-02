import type { AggregateReadAllowance, AggregateReadRule } from "./aggregate-reads.ts";

// The reviewed exceptions to "derived state is advanced, never recomputed"
// (AGENTS.md section 7). Each entry names one scope and why its caller runs
// the read only once: an explicit person command, a CLI invocation, startup,
// recovery, a migration pass, or one lifecycle event. A scope on a hot path
// (per store change, per fact batch, per tick, per live subscription, or per
// member of a loop inside one of those) never belongs here: it advances from a
// position it keeps, or reads the owning live state.
//
// The check fails on an entry that no finding needs, so every retained
// allowance must name a current finding.

const FULL: AggregateReadRule = "full-aggregate-read";
const LOOP: AggregateReadRule = "durable-read-in-loop";

export const AGGREGATE_READ_ALLOWLIST: readonly AggregateReadAllowance[] = [
  // Person commands and CLI invocations.
  { file: "src/orchestration/app-service/project-state/worker/cloned-project-state.ts", scope: "dropHandovers", rule: LOOP, reason: "one `flywheel remote machines setup` clone, once per session of the private copy that handed over a command or a script" },
  { file: "src/orchestration/agent-runtime/background-execution/saved-work-end.ts", scope: "removeUnnamedFiles", rule: LOOP, reason: "once at an executor's start, once per session directory that still holds a private file of saved work, which is empty unless a planned replacement or a crash left one" },
  { file: "src/orchestration/app-service/account/former-projects.ts", scope: "formerProjects", rule: FULL, reason: "once for the account, at the first start of the account service that converts the list of releases up to v0.1.7; before that also one terminal launch in the account home or one `flywheel remote` invocation, read-only over a store that another process owns" },
  { file: "src/orchestration/modules/remote/cli/clone/clone-source.ts", scope: "chatProfiles", rule: FULL, reason: "one `flywheel remote machines setup` clone, read-only over a store that another process owns" },
  { file: "src/cli/events/event-search.ts", scope: "reconstructPromptForRequest", rule: FULL, reason: "one `flywheel events` CLI invocation reconstructs one request's prompt" },
  { file: "src/orchestration/modules/development/cli/cache-report.ts", scope: "run", rule: FULL, reason: "one development `cache-report` CLI invocation" },
  { file: "src/orchestration/modules/development/cli/efficiency.ts", scope: "run", rule: FULL, reason: "one development `efficiency` CLI invocation" },
  { file: "src/orchestration/modules/development/cli/reads.ts", scope: "reopenedChats", rule: FULL, reason: "one development `reads` CLI invocation" },
  { file: "src/orchestration/modules/development/cli/reads.ts", scope: "reopenedChats", rule: LOOP, reason: "one development `reads` CLI invocation, one newest-fact seek per time a chat became active" },
  { file: "src/orchestration/modules/workflows/cli/verify.ts", scope: "verifyStoredWorkflowRun", rule: FULL, reason: "one `flywheel workflows verify` CLI invocation" },
  { file: "src/orchestration/session/diagnostics/execution-evidence.ts", scope: "readExecutionEvidence", rule: FULL, reason: "one `flywheel events evidence --session` CLI invocation" },
  { file: "src/orchestration/session/diagnostics/execution-evidence.ts", scope: "readExecutionEvidence", rule: LOOP, reason: "one `flywheel events evidence --session` CLI invocation, once for the root and each descendant it names" },
  { file: "src/orchestration/modules/learning/skills/skill-load-stats.ts", scope: "collectSkillLoadRecords", rule: FULL, reason: "one `flywheel skills why` CLI invocation" },
  { file: "src/orchestration/modules/learning/skills/skill-load-stats.ts", scope: "collectSkillWriteRecords", rule: FULL, reason: "one `flywheel skills why` CLI invocation" },
  { file: "src/orchestration/modules/papercuts/disposition-writer.ts", scope: "dispose", rule: FULL, reason: "one papercut_dispose tool call" },
  { file: "src/orchestration/session/conversation/transcript/tool-result-meta.ts", scope: "readToolResultDisplayMeta", rule: FULL, reason: "decorationFailureOutcomes in scripts/regenerate-output-seam-corpus.ts reads one corpus case per regeneration; no production caller" },
  { file: "src/orchestration/workflow-host/lifecycle/controller.ts", scope: "terminalControl", rule: FULL, reason: "controller.ts:295,463 checks control per explicit Resume or send command; a send to a stopped host also checks again through Resume" },
  { file: "src/orchestration/modules/development/benchmark/persona/results-pages.ts", scope: "writeResultsPages", rule: LOOP, reason: "one `bench:tables` invocation or the end of one benchmark command, once per persona results page file, never a store read" },
  { file: "src/orchestration/modules/development/benchmark/persona/results-pages.ts", scope: "staleResultsPages", rule: LOOP, reason: "one `bench:tables --check` lint invocation, once per persona results page file, never a store read" },
  { file: "src/orchestration/session/agent-input/agent-input-decision.ts", scope: "voidUnclaimedDecisions", rule: LOOP, reason: "once when a person message supersedes a paused turn, per unclaimed decision" },

  // Startup, recovery, and replacement.
  { file: "src/orchestration/modules/cloud-agents/agents/life/machine-holds.ts", scope: "readAll", rule: LOOP, reason: "one agent's own cells at its launch, Resume, or end; and every session that holds a cloud machine once when the project opens and at the sweep that follows, which the store's index names, so a project without cloud machines reads none" },
  { file: "src/orchestration/modules/cloud-agents/connection/machine-records.ts", scope: "committedEdits", rule: FULL, reason: "once per session when a new runtime takes a cloud machine over and the machine offers edits that a crash left unconfirmed, and once for each further offer after a write that failed, because the store can hold a batch whose answer was lost; no live owner holds either" },
  { file: "src/orchestration/session/conversation/transcript/tool-result-meta.ts", scope: "replay", rule: FULL, reason: "seeds a session's tool sources once, the first time a transcript names it; later replays advance the shared cursor" },
  { file: "src/orchestration/session/control/children/child-session-reconciliation.ts", scope: "prepareLifecycleAppends", rule: LOOP, reason: "one sequence probe per child whose newest run this sweep settles and whose parent call or notification still needs a write: publishSubagentCompletions returns before it for a group with nothing to write, so a sweep that delivers nothing probes no child. The lifecycle append guard needs the child's whole aggregate sequence, which the type-filtered run owner does not see" },
  { file: "src/workflows/view/view-store.ts", scope: "readWorkflowStatees", rule: LOOP, reason: "seeds each workflow's queue status once, the first time a reader names it; later reads advance the shared cursor" },
  { file: "src/orchestration/workflow-host/recovery-commit.ts", scope: "assessRecoveryEvidence", rule: FULL, reason: "once per assessment identity of a degraded, paused workflow: the recovery fold keeps the identity until a fact other than a valid settings update reaches the aggregate (vm/recovery/recovery-fold.ts:213), and an executable run never reads it" },
  { file: "src/orchestration/app-service/project-state/worker/project-state-recovery.ts", scope: "recoverSessionConversations", rule: FULL, reason: "the recovery gate or its background task repairs each session once per recovery pass" },
  { file: "src/orchestration/app-service/project-state/worker/project-state-recovery.ts", scope: "recoverRetainedDeletions", rule: LOOP, reason: "startup recovery, once per retained deletion root" },
  { file: "src/orchestration/app-service/project-state/worker/project-state-recovery.ts", scope: "recoverOrphanedChildRuns", rule: FULL, reason: "the deferred stale-session recovery pass, once after readiness" },
  { file: "src/orchestration/modules/project-notifications/recovery.ts", scope: "recover", rule: FULL, reason: "recovery of a notification aggregate: once in the startup-recovery migration, or once when the account first holds a profile's journal (profile-journals.ts)" },
  { file: "src/orchestration/modules/project-notifications/recovery.ts", scope: "recover", rule: LOOP, reason: "recovery reads each notification aggregate of one store once, inside its own retirement guard" },
  { file: "src/orchestration/modules/project-notifications/recovery.ts", scope: "recoverNotificationStore", rule: FULL, reason: "startup recovery of the project store's notification aggregates, once in the module's startup-recovery migration" },
  { file: "src/orchestration/session/file-mutations/file-mutation-recovery.ts", scope: "reconcileWorkspacePendingFileMutations", rule: LOOP, reason: "workspace recovery at the start of one headless task, per session with pending mutation evidence" },
  { file: "src/orchestration/session/history/continuation-row-conversion.ts", scope: "convertContinuationRows", rule: LOOP, reason: "one startup conversion read per session with a continuation row from an earlier release" },
  { file: "src/orchestration/session/command-handover.ts", scope: "readHandovers", rule: LOOP, reason: "the background index passes one session; a successor reads all sessions once at command adoption" },

  // One lifecycle event of one session or workflow.
  { file: "src/orchestration/modules/review/fill.ts", scope: "pushCommands", rule: FULL, reason: "once per chat, when a client first needs its changes: it finds the push commands from before Review observed any, in pages that give way, and the recorded review.filled fact ends it for good" },
  { file: "src/orchestration/modules/subagents/execution/session-authority.ts", scope: "publish", rule: FULL, reason: "one child-session publication verifies its prompt" },
  { file: "src/orchestration/session/manager.ts", scope: "appendChildPublication", rule: LOOP, reason: "one create, fork, or context publication, per destination and parent guard" },
  { file: "src/orchestration/modules/workflows/history/tool-summary.ts", scope: "readFinalActivity", rule: FULL, reason: "the computation of a final workflow card (completed or canceled, so no turn moves it), once per final workflow when a client first draws its card: the entry it records serves every later pass, and the projection fold cache keeps it across restarts" },
  { file: "src/orchestration/session-store/duration.ts", scope: "readEpisodeEvidenceEnd", rule: LOOP, reason: "once per cut interval: modules/workflows/runs/duration.ts cutLength runs it once for each interval that a recovery root, a damaged row, or a damaged epoch cut (workflows/vm/recovery/control-activity.ts), and holds the result; recordCutEpisode (:56) passes one session during the startup recovery claim (project-state-recovery.ts:140)" },
  { file: "src/workflows/context-bundle/context-recovery.ts", scope: "readWorkflowInputSeed", rule: FULL, reason: "modules/workflows/runs/run-record.ts:112 serves controller.ts:343 on each explicit Resume, including the Resume that sendWorkflow invokes for a stopped host at :447" },
  { file: "src/workflows/run/definition-provenance-projection.ts", scope: "readRunDefinitionLineage", rule: FULL, reason: "once when a workflow run resolves its definition" },
  { file: "src/workflows/control-facts/session-fact-source.ts", scope: "holdsControlHistory", rule: FULL, reason: "once when a rootless nonempty aggregate needs its workflow-family boundary" },
  { file: "src/workflows/vm/recovery/workflow-view.ts", scope: "rebuildTree", rule: FULL, reason: "one reconstruction per unreadable tree fact, shared across live row-only states (workflow-view.ts normalizedWorkflowView); the next companion that changes the tree replaces it (view/view-diff.ts)" },
  { file: "src/workflows/vm/host/host.ts", scope: "performPreflight", rule: FULL, reason: "one workflow host preflight on launch or resume, cached for the run" },

];
