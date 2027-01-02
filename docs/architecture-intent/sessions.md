# Sessions Architecture Intent

This file states how Flywheel organizes sessions, conversations, child sessions, and their lifecycle.

## ARCH-SESSIONS-001: A session holds one conversation, and a workflow is not a session

Every chat, subagent, and workflow agent is a session with one identity and exactly one agent conversation, held as a durable conversation tree. A workflow identity never names or resolves as a session, and two runs of one definition are two workflows whose agents have separate sessions. Definition provenance is recorded apart from run identity.
Not: An orchestration session that owns a workflow's agents.

## ARCH-SESSIONS-002: Each session concern has exactly one authority

Session metadata alone owns a session's kind, label, lifecycle, conversation identity, workflow membership, local choices, and relationships. The conversation tree owns resumable messages. The workflow aggregate owns the run's configuration, launch binding, request, and control. The session store owns the active runner pool and the runtime projection of live output, tokens, cost, and activity. Cross-references between these owners are pointers, never copies.
Because: Labels, lifecycle, and launch relationships are not conversational history.
Not: The conversation tree or the session store as owner of lifecycle or relationships.

## ARCH-SESSIONS-003: Persisted lifecycle has two states and one owner

Persisted session lifecycle is only active or inactive, and the session manager is its sole authority and the sole authority for session relationships. Every lifecycle change goes through the session manager, and clients read lifecycle only through protocol projections. Deletion is an action, and workflow outcome, history, parent and child links, and child supervision live with their own owners, never as session states.
Because: Extra status fields, shadow signals, or new state stores create competing lifecycle authorities.
Not: Archived, trashed, completed, or paused session states, or a status field on another store.

## ARCH-SESSIONS-005: Every session that replays is an ordinary session

Every session whose metadata replays is an ordinary loadable session. Metadata replay creates no provenance, refusal, or notice states and no separate directory lifecycle.
Not: Special lifecycle states for sessions from other builds or moved directories.

## ARCH-SESSIONS-006: Auxiliary work belongs to the session or workflow that performs it

Auxiliary work belongs to the session or workflow aggregate that performs it and never creates a synthetic session. A chat's session-scoped module hosts outlive individual turns and own the cancellation and awaited disposal of that auxiliary work. Typed execution resources belong to the agent sessions that use them, while workflow bookkeeping and work-owner controls belong to the run.
Not: A synthetic session for each auxiliary task.

## ARCH-SESSIONS-007: The session directory is disposable

Durable session state, including each conversation's checkpoint and every earlier version, lives in the project store. The session directory holds only an ephemeral process lock and disposable scratch, in the project's data directory and in the same state generation as the project store. Deleting a session removes its directory before it records the deletion, and its facts are erased later (ARCH-SUBSTRATE-050).
Because: A recorded deletion whose directory survives leaves artifacts that no listed session names, while a missing directory is one a later start creates again.

## ARCH-SESSIONS-008: Each conversation owns one versioned checkpoint

Each conversation owns one typed checkpoint whose every version is a durable fact in its session's history, and the current checkpoint is the latest version regardless of branch or rewind. Each write validates the complete checkpoint. It refuses, without changing anything, a write that grows the part it changes, the design intent with the decisions or the working state, and leaves it above that part's limit in rendered bytes. A decision append is never refused. A replacement of the decisions only removes decisions; it never adds or edits one. A learning review keys its checkpoint by its review run.
Not: Silently truncating a checkpoint to fit its limit.

## ARCH-SESSIONS-009: Every started child has a durable child session before it runs

Every new subagent and every started workflow attempt receives its own durable child session, conversation, and run binding before it acquires a slot or a runner. Only a script's call waits for its slot first (ARCH-SESSIONS-056). An agent that never starts creates no session. A subagent's publication binds it to the parent tool call atomically and records its task and complete instructions first. A workflow attempt's session publishes under the launching chat, in the commit of the attempt start. A failed-run reopen binds its new attempt to that session (ARCH-SESSIONS-012). Workflow scheduling stays in the workflow host, outside subagent admission.
Not: Ephemeral or inline child conversations, or conversation persistence as a runtime mode.

## ARCH-SESSIONS-010: A child owns its own state, and the parent owns only the call

A child session owns the delegated agent's conversation, runs, request evidence, usage, budget, lifecycle, scratch, recovery, and inspection surface. The parent owns only the launching tool call, its eventual result, and the live link that routes control and completion, and it never mirrors child state. Clients inspect a child through the ordinary session views.
Because: A parent-owned record cannot give the child independent lifecycle, scratch, recovery, or inspection without duplicating session machinery.
Not: Rebuilding a child's context from the parent transcript's card output.

## ARCH-SESSIONS-011: A workflow agent inherits its run's choices through membership

A workflow agent's membership is immutable and binds it to its run, from which it reads its auth profile and execution directory. The agent owns only its explicit local model overrides.
Not: A synchronized copy of the run's choices in each member session.

## ARCH-SESSIONS-012: A reopened workflow agent keeps its session; other new attempts get new sessions

Each workflow retry and overflow continuation runs in a new attempt session, and earlier attempt sessions stay immutable history. A failed-run reopen continues in the failed attempt's session and conversation. Each subagent run binds to one parent session, conversation, and tool call before it executes. A Resume after a partial or failed outcome starts a new run in the same child session under the original binding. It never rewrites an earlier run or a settled parent result. Interrupt, planned replacement, crash recovery, and in-run provider recovery keep the current run, and a completed or canceled workflow admits no new conversation.

## ARCH-SESSIONS-013: Live ownership is distinct from immutable ancestry

A live child link exists only while the child's current binding names that parent. Replay uses the launch binding unless a recorded adoption exists. The latest such record supplies the current binding without rewriting the launch. Only the live binding authorizes completion, direct-child control, settlement, and deletion. Immutable creation, link, adoption, and fork facts serve inspection and accounting, survive unlink, stay until their deleted chat is erased, and tolerate missing endpoints. Live child supervision is derived runtime state.
Because: Launch, adoption, and fork lineage is history, not current ownership.

## ARCH-SESSIONS-014: Deletion follows current work ownership under one fence

Recursive and automatic deletion follow current work ownership: workflow launch bindings, immutable membership, and current child bindings, including a workflow's members and their nested children. Deletion admission, activation, and child publication serialize under one structural mutation fence, so no child publishes under a parent whose deletion was admitted. Deletion settles from leaves to root, and recovery keeps the admitted target set. Automatic deletion of unused chats is an account-scheduled lifetime owner that deletes through the public delete path and never opens a dormant project for cleanup.
Not: A generic cascade over launch and fork lineage.

## ARCH-SESSIONS-015: Each child kind's owner controls its children

Each module that launches child sessions registers the owner of its child kind, which supplies the child's Stop, the parent's Resume, the child's latest cut, and its progress. The kernel finds a child from its durable launch binding, never from the parent runner's memory, and routes each control to that owner, so kernel code reads no module-owned fact. A parent controls only its own children through the kernel's process control, the dispatch tool starts children and never controls them, and progress derives from the child's own records on every read.

## ARCH-SESSIONS-016: Stop addresses one call

Stop targets the parent's call for a subagent, a child workflow or an agent's background command. A person's shell command has its own identity for Stop. Neither uses chat interrupt. Stop is durable and distinct by actor. A child's Stop is its Cancel and is final: no later Resume or message continues the child, and it cancels the child's non-final children. Concurrent Cancel and Resume of one waiting run cannot both take effect, so neither settles or starts the wrong attempt.
Not: A child-specific Stop control or a Stop through the child's chat interrupt.

## ARCH-SESSIONS-017: Child controls run only after their call commits

Interrupt, resume, and stop of a child are not concurrency-safe. They run only after the assistant message that calls them commits, so a crash never leaves a child control without its call in parent history. For a control that a script makes, that message is the one that holds the script. The runtime and crash recovery read a call's contract from the tool registration recorded with that call, never from its input alone.

## ARCH-SESSIONS-018: Interrupt is the one cut inside a session, and its actor is a parameter

Interrupt is the one cut inside every agent-shaped session: a chat turn, a subagent run, and a workflow agent. It is the ordinary per-session interrupt with its actor, the person, a parent agent, or the runtime, as a parameter that its turn-end record keeps (ARCH-SESSIONS-035). A chat's Interrupt never ends background work, which keeps its own Stop or Cancel through the parent's call. A child's Interrupt that leaves it waiting for a Resume ends its commands and pauses its subagents, which Resume continues. Interrupt and continuation of one session take turns in one lane where the person's latest decision wins.
Not: A person-facing pause beside Interrupt, or a separate interrupt-actor field beside the turn-end record.

## ARCH-SESSIONS-060: A person's interrupt of a child with their unread message cuts the turn, not the run

A person's interrupt of a subagent or of one workflow agent that holds their unread message cuts only the turn. The same run records the turn end and continues with the message in its live loop, and keeps its slot, environment, background work and children. An interrupt of a whole workflow holds the run.
Not: Ending the run and resuming it at once, which releases and reopens its environment.

## ARCH-SESSIONS-055: An interrupt waits for no store read and no other session's save

An interrupt reads nothing durable before it cuts, and its writes pass the queued writes of other sessions. Order within a session and an aggregate never changes.

## ARCH-SESSIONS-019: One predicate decides whether a parent may continue its child

One admission predicate decides both whether a parent may resume its child and whether a parent's message continues it: the parent may continue every non-final cut that a person did not make. Behind a person's interrupt, the parent's Resume refuses and its message stays held. After any Cancel, every Resume and message refuses. Rules test for the runtime actor, never for the person.

## ARCH-SESSIONS-020: A child runs only under its direct parent's live runtime

Every subagent run, including a Resume, a parent's message, and recovery after an exit, runs in the shared runner host through its direct parent's live host. It borrows the parent's child slots and foreground command control but keeps its session identity, role, and profile. It also borrows the parent's execution environment, unless its launch gave it another (ARCH-SESSIONS-058). Without a matching live parent host, Resume refuses, and a child ends when its parent's host closes. An unsettled run that does not continue becomes crash-interrupted and inactive. Resume reads its binding, saved task, capabilities, limits, conversation, and queued input.
Because: The session actor, runner host, and durable run binding already own continuation and recovery.
Not: A private host, adoption path, child-specific coordinator, or child process for a subagent.

## ARCH-SESSIONS-021: A new child run requires explicit direction

A new assignment after completion requires direction from the person or direct parent, immediate or recorded as a trigger. The subagent keeps its conversation and binding. Each run owns its handoff and notification decision. Earlier results stay immutable. A workflow agent's conversation can seed a separate assignment without extending the workflow. Resume continues unfinished work only. Recovery continues the same unfinished run only when an exit cut its work. Deliberate interruptions stay interrupted. Provider recovery remains inside the run.

## ARCH-SESSIONS-022: Child completion is reconciled from durable authorities

Child completion derives from the child's terminal run facts, the run binding, and the parent conversation's tool state. Reconciliation settles a pending parent tool call and holds any owed model-visible notification in one atomic publication keyed by the child runs it covers, for every kind of parent. A reportable completion stays owed until its keyed entry commits into the parent conversation, failed delivery is scheduled again, and recovery never runs the child again to recover a result.
Not: A parallel deduplication table or delivery receipt for completions.

## ARCH-SESSIONS-056: A script reads the result of a subagent that it started

A subagent that a script starts binds to the nested call, whose input commits before the launch. It runs on the session's lifetime, and only the wait follows the script. Taking the result confirms delivery. Only that assignment settles without notification while the script owns the call or after it takes the result. When the call failed or was cut, or no live script owns it, it publishes the result and the notification (ARCH-SESSIONS-022). A script's call waits for a free child slot before it publishes the child, so no script fills the queue with sessions.

## ARCH-SESSIONS-023: One outstanding-work set governs waits and handoff

A session's background registry holds the agent's work and owed results as one set, which waits, automatic completion and handoff readiness all read. The person's commands stay outside that set (ARCH-TOOLS-031). Standing work, such as a comment watch, runs until stopped and wakes the session with notices. It owes no result, so no wait parks on it and it holds no turn open, but it blocks a handoff until the agent stops it. A child that its parent or the runtime interrupted leaves the set, while a child that a person interrupted stays in it.

## ARCH-SESSIONS-024: Handoff admission is one verdict at stream start

A subagent or workflow agent decides handoff admission once for each handoff call, when the call starts streaming. The recorded verdict governs execution without a second readiness check. With no outstanding work, admission closes new background work, holds input, and lands the agent's changes (ARCH-TOOLS-096). When nothing is left to land, every kind of input and every other tool closes. A landing that is refused opens them again and delivers the held input. Once the handoff result is durable, the agent loop ends without ordinary turn-end policy.

## ARCH-SESSIONS-027: One kernel boundary delivers session input

Every direct message to a session, from a person, its direct parent, or another session, takes one kernel delivery boundary that targets the exact session through its registered live control. A person's send names only the session, and the runtime routes it to the owner of the session's kind. Consumed input becomes exactly one canonical user entry at the next save point of the same run.
Not: A separate send per session kind, or a child-specific message channel.

## ARCH-SESSIONS-028: Workflow input crosses a separate work-owner boundary

Input addressed to a workflow crosses a work-owner boundary distinct from session delivery, never a session alias. Parent or person direction becomes an addressed addendum that each covered agent reads once, and peer information is consumed by one reader. With no live control, accepted session input stays durable for authorized continuation and never transfers to an unrelated workflow sibling.

## ARCH-SESSIONS-029: The sender's identity reaches only the provider request

The sender's identity is added only to the provider request, and the stored entry keeps the message text alone. Submission identities likewise never enter provider message bodies.

## ARCH-SESSIONS-030: Submission identities survive merging and recovery

Every submitted input carries one opaque client submission identity, and merged queued inputs keep all of theirs. The committed message records those identities, so recovery replaces local rows by identity, never by matching text, and a resent send answers success (ARCH-SUBSTRATE-038). A chat open can likewise name its chat identity so that a repeated open converges on one chat.

## ARCH-SESSIONS-031: Unread input returns to its sender without becoming model input

When a recipient ends, input that no intended reader can consume settles. Parent input can ride the terminal result, and each other session sender receives one durable notice. A successful handoff withdraws unread human input before recovery can adopt it and keeps it as a display-only notice in the root chat. Only a lossless atomic claim naming a submission identity of the sending window can release its pending return. An unclaimed return stays claimable until the session is deleted, and returned input never becomes child or parent model input.
Not: Reservations, takeovers, or a separate replay domain for returned input.

## ARCH-SESSIONS-032: Reply waits exist only between parent and child

A reply wait exists only between a session and its direct parent or its own child, and the runtime refuses any other wait, and any wait that would close a cycle, before it delivers anything. A wait is one item of the waiter's outstanding work, so the run cannot complete while it is open. Its durable hold is the session's one record of open waits, which a successor run registers again.
Because: A wait between any other sessions parks one session on work that the other owns.

## ARCH-SESSIONS-033: The peer wake bound derives from history

The wake limit's hop count derives from each turn's inputs in recorded history: a person's message and a launch reset it, a peer message advances it, and parent-child exchanges and answered reply waits do not. Neither an interrupt nor background work resets a chain, and a resumed loop never holds a higher hop than the live loop held.
Not: A separate durable hop counter.

## ARCH-SESSIONS-034: No commit splits a tool exchange

The turn owner alone declares when a conversation writer is inside a turn, and a save point within the turn never ends it. Only an idle writer appends directly and runs interruption recovery. Notices that arrive mid-turn commit only when no tool call awaits results, the turn ends, or the writer is idle.
Because: An empty buffer after the tool-call barrier is not the end of the turn, and recovery must never mistake a live turn's results for a dead process's.

## ARCH-SESSIONS-035: Turn ends are recorded in the conversation

A turn that ends without an answer records one turn-end entry where it ended, naming its reason and, for an interrupt, its actor. An exchange that the runtime answers itself records a settled entry that closes only that exchange. Resumability and every client's interrupted, crashed, and resumed state derive from these records. They never derive from what began a process end or whether a stop finished. The live parked loop and the durable conversation hold the same record.

## ARCH-SESSIONS-036: New turn-end spellings degrade to a known reason

A new turn-end reason or actor is spelled so that an older release reads it as the nearest reason it knows, and an older release reads an unknown record as a crash that admits Resume. The stored entry never changes.

## ARCH-SESSIONS-038: Attachment and passive reads never continue work

Open tabs attach on open and reattach. Attachment and passive reads never start turns. Without a visible tab, work starts or continues only after an exit cut, a restored wait, explicit input, or an authorized trigger.

## ARCH-SESSIONS-039: Saved execution state decides continuation

An active session and its recorded exit cut decide whether work continues, with no separate authority record. For a workflow run, the hosted record stands for active and the committed state decides whether it needs a host. An interrupt ends automatic continuation but keeps accepted input. Capacity waits keep their recorded times. One account wake owner asks the executor to continue saved work without a client. The executor continues parent hosts before their children.

## ARCH-SESSIONS-040: Session close is the ordinary-work boundary

Session close stops new admission and aborts foreground and queued shell operations. For a planned replacement, it hands running managed commands to the next build. It waits for every admitted dispatch to settle and ends every remaining registry task. It closes the host shell runtime only after its active work settles. Settlement callbacks, which close later completion notifications, drain last, and one failed callback never stops the others. Runtime-generation disposal and final host disposal close ordinary work in the same order before they release the process guardian. No close reports settlement while the shell runtime still has active work.

## ARCH-SESSIONS-042: A fork carries complete causal state and publishes only when valid

A fork begins at a coherent committed boundary. It inherits every durable state slice that can affect later context, including the conversation checkpoint, or it invalidates and rebuilds that slice. Resume verifies a complete durable prefix. A fork writes the selected branch, its recorded corrections applied, into a new conversation and validates it before it publishes the destination session and fork relationship. A failure leaves no half-listed session. A tool exchange open at the fork point stays out of the copy and never refuses the fork. A non-final workflow's agent conversations resume but are not chat forks.
Not: Forking only the conversation messages while keeping incompatible workflow, handoff, file, or tool state.

## ARCH-SESSIONS-057: A fork records what its copied cards state

Before it is published, a fork records in its own session what the card of each copied subagent and workflow call states at the fork. A run that had not ended is recorded as interrupted, with its progress and its active time until then. The fork's transcript reads only these records. Only the link asks whether the run still exists. The records hold what a card shows and never a whole result. A card that cannot be read at the fork gets no record.
Because: The source's later work, the cleanup of its progress, and its erase must not change the copy.
Not: A card that reads the source through the fork point, or an erase that keeps a run for its forks.

## ARCH-SESSIONS-043: A side conversation never writes into the main conversation

A side question runs on a copy of the chat's live context and appends nothing to the main conversation. Its bounded history is the one runtime-only conversation, owned by a session-scoped module host and ended by that host's disposal, while its request usage and inspection stay durable. Only an explicit keep action publishes it as an independent chat, before any navigation can show it.

## ARCH-SESSIONS-044: The runtime sets each message's producer

Each message has one durable producer that the runtime sets from the tool context or recorded trigger authorization and the model never sets. A parent's message is delivered only after the session authority rechecks the durable direct-parent binding, and delivery decides delivered, held, or refused from recipient state and producer provenance alone.
Not: Sender identity supplied by the model.

## ARCH-SESSIONS-045: Human provenance is explicit, never inferred

A person's message carries explicit human provenance on its canonical entry through queued recovery and compaction. A user role alone never establishes it, and unmarked history stays unknown. Completion notices and background notifications are system-origin input and never count as a person's turn.

## ARCH-SESSIONS-046: Turn-end records are facts, never instructions

Interrupt and crash records are model-visible facts, never instructions to continue. An interrupt record says that a tool call may have partially executed only when the turn's last results include an interrupted result. Recovery writes a crash record for an open turn before any other write lands in the session. It writes none over a branch that already ends at a turn-end record, or for a settled workflow attempt.

## ARCH-SESSIONS-047: Each session owns an append-only conversation tree

Each session owns its own append-only conversation tree whose entries have stable identity, parentage, time, and a discriminated kind. The tree carries model-visible messages, display-only entries, compaction entries with explicit reconstruction boundaries, branch summaries, leaf movement, and corrections. Compaction, fork, and correction never destructively rewrite source history.
Because: Branching, compaction, display-only filtering, and save points become destructive rewrites in a flat log.
Not: A flat message log, or one project-wide tree that couples session durability and conflates session relationships with conversation parentage.

## ARCH-SESSIONS-048: Concurrent appends chain off the leaf they guarded

Several writers can extend one conversation. Every append that extends the active branch chains its entries off the leaf that its sequence guard read. A concurrent commit then fails the guard, and the append rebuilds from the newer leaf. No append attaches to a leaf that no longer ends the branch.
Because: An append to a stale leaf drops another writer's entry off the active branch.

## ARCH-SESSIONS-049: Turns commit at save points

A user turn commits before its provider request begins. Assistant output and tool plumbing accumulate in the writing process and commit as one validated batch at a save point (ARCH-SESSIONS-034). The store append is the durability boundary, and the in-memory projection advances only after it succeeds. Unflushed output is visible only to the writing process, forks and compaction operate on committed history, and ordered disposal performs a final flush.
Not: Fire-and-forget disposal of the conversation, which loses data.

## ARCH-SESSIONS-050: A pending question ends its conversation until it settles

While the last exchange of a chat's conversation holds an ask whose question is pending, the conversation accepts only results of that exchange. Every other input stays in its durable hold and starts no turn. Settlement appends the ask's result, then the held input in arrival order, and continues the turn through the session's continuation lane. The chat's conversation writer owns this rule and answers it from live session state, for a running loop and for a chat at rest alike.
Because: An entry after the ask separates the call from its result, so the answer has no place in the model's history.
Not: Reordering entries when a request is built, or settling the question when other input arrives.

## ARCH-SESSIONS-051: A chat records its stop for the person and its next start

A root chat's runner records one fact when its turn ends with nothing awaited, while standing work can still run (ARCH-SESSIONS-023), and one when a turn starts. The stop names the final message or the failure. The loop's own park decision produces it. Recovery records the stop for a chat whose owner died after the final message and before the fact.
Because: The conversation's tail reads the same while work that the chat started still runs.
Not: A stop inferred from the conversation's tail, or a turn state on session metadata.

## ARCH-SESSIONS-052: A read receipt is a fact that presence produces

Each chat has one durable read position in the project store. A client reports which chat the person is at, as live connection state. The account service records the read position when that presence ends, when the chat stops while it holds, and on an explicit mark. Rendering, attachment, and transcript reads record nothing.
Because: Every client and device must agree, and a write for each message would grow with output.
Not: Read state in a client, on a device, or on the session row.

## ARCH-SESSIONS-053: The write gate keeps every tool exchange whole

Every append to a conversation keeps each tool exchange whole. Results follow their call with no other entry between them, possibly over several commits, and each call gets at most one result. The conversation's write gate refuses any other extension, and no writer lowers it into a gap entry. A turn owner commits an explicit result for each call that it will never run.
Not: Storing a damaged batch as a gap entry that hides the damage.

## ARCH-SESSIONS-054: Only the turn owner closes its open exchange

Only the live turn owner writes results into its conversation's open tool exchange. Activation, reattach, Resume, and recovery write there only when no turn owns it: no live turn runs in this process, and the owning process is proven gone. A result that says a call did not finish needs that evidence.
Because: The committed branch does not show results that a live turn still holds.

## ARCH-SESSIONS-058: A child in its parent's directory shares its parent's machine

The main chat's workspace is never inherited. Its edits land before dispatch, and it incorporates returned edits before its next workspace operation. A nested child whose execution directory lies inside its parent's work tree works on its parent's cloud machine, and only the parent's landing brings that work back. The parent's changes land before a child starts anywhere else, and a conflict refuses that launch.
Because: A child on another computer otherwise works, or publishes, without the files that its parent just wrote.

## ARCH-SESSIONS-059: Work that did not land fails its attempt

An attempt whose changes cannot land ends as failed, for a subagent and a workflow agent alike. Its typed result names the files and the kept copy, so no parent or later phase reads it as completed. A Resume or a later attempt continues from the kept copy, which stays until its work lands or its session is deleted.
