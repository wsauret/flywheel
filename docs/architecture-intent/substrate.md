# Substrate Architecture Intent

This file states how Flywheel keeps durable history, derives projections from it, assigns one owner to each value, and recovers and retries work from that history.

## ARCH-SUBSTRATE-001: One source of truth per value

Every value has exactly one owning store, and everything downstream of it is a derived view. A value never also lives as a shadow signal, an adapter property, a registry field, or a duplicated status. State drives effects, and an effect never writes back the state it was derived from.

Because: Shadow copies drift and create update cycles that no single owner can reconcile.

## ARCH-SUBSTRATE-002: Facts and projections own durable state

Every Flywheel-owned durable value is append-only typed facts plus deterministic projections, unless another architecture statement assigns it a different authority. Each new durable value declares its fact owner, aggregate scope, projection consumers, and cache policy. New per-session runtime state is a typed fact in the project store and a projection that reads it.

Because: A mutable latest-state record cannot explain why a value exists or which evidence caused a transition.

Not: A status field, shadow record, or per-session file that is written independently of the facts it summarizes.

## ARCH-SUBSTRATE-003: Projections and caches are rebuildable views

Workflow state, session summaries, accumulated context, budgets, metrics, and inspection surfaces are projections over their owning facts. Snapshots, indexes, materialized views, persisted folds, and caches may accelerate reads, but stay rebuildable and non-authoritative. Each records the fact prefix or content identity and the code identity or format version that built it. When it cannot prove those inputs current, it is a miss, never a conversion or a warning. A stored representation that cannot be rebuilt from its declared inputs is an authority and is governed as one. Inspection surfaces read projections and keep links to their source facts.
Not: Treating rendered output, indexes, snapshots, or runtime caches as authority because they are recorded.

## ARCH-SUBSTRATE-054: A cache that rebuilds may keep its last output on display

A cache that is a miss and must rebuild may keep showing its last output, marked as updating, until the rebuilt value replaces it. No fold, decision, or later cache reads that output.

## ARCH-SUBSTRATE-004: External systems of record keep their authority

An external system of record remains the authority for its own values. Flywheel records what it observed and the transitions it attempted, and never presents a recorded observation as the owned current value.

## ARCH-SUBSTRATE-005: A fact earns durability through a consumer

A record becomes a fact only when a projection, replay, resume, or recovery consumer reads it. Request audit evidence is session state that lives as long as its session. Diagnostics that nothing replays, such as raw provider stream milestones and deltas, are debug-log records that stay searchable beside the store. They are never facts or session-directory files, and no projection or product behavior reads them. Only the debugging search and the development module's reports read them back. A new fact family names its aggregate, schema owner, causality, and projection consumers.
Because: Causal detail without a consumer turns the store into telemetry clutter and an untyped dumping ground.

## ARCH-SUBSTRATE-006: Every fact has explicit scope and parentage

The logical substrate distinguishes workspace, session, workflow, conversation, and child-run scopes wherever the distinction affects ownership or causality. Every fact has a stable aggregate, a schema owner, an actor, a causal parent where one applies, and an ordering rule. Cross-scope projections join facts through recorded identities, never through inferred timing, file names, or ambient process state. Physical storage may be shared or split across tables and aggregates.

Not: One physical global log; logical coherence and stable identities matter, not storage locality.

## ARCH-SUBSTRATE-007: Causal chains join through recorded identities

Flywheel can explain each chain from a user goal through launch, work node, assembled prompt, model request, tool or subagent result, handoff and validation, and recorded effect to the proof shown to the user. Durable facts carry the identities and request evidence that join these steps, and transitions record why they occurred, not only the resulting status. Important decisions never live only in prompts, logs, cache rows, or UI prose.

Not: A dedicated causal-graph projection.

## ARCH-SUBSTRATE-008: Nondeterministic boundaries are recorded with honest replay limits

Every boundary where nondeterminism enters records enough identity, inputs, outputs, hashes, and causality to explain what happened. These include model calls, tool calls, shell commands, file observations, network responses, user actions, and external-system transitions. An unrecorded boundary is an architectural defect. Replay at a boundary only serves the recorded result, verifies that the same request would be made, re-executes an allowed effect and records a new outcome, or stops because the boundary cannot be replayed safely. Captured text never makes an environmental side effect replayable, and runtime caches and provider continuation ids are never replay authority.
Not: Claiming that a replay of recorded history reproduces the external world byte for byte.

## ARCH-SUBSTRATE-009: Meaning arrives only by appending

Correction, supersession, retry, re-specification, and recovery are new facts, never edits to recorded history. A correction names the entries it replaces and states what each now reads as, and the fold that reads that history applies it. A different future forks from a coherent prefix and appends. Git history is not a substitute for runtime causality.

## ARCH-SUBSTRATE-010: Runtime events are one closed union

Runtime events form one closed discriminated union in the shared foundation layer, and every consumer of it is exhaustive. A new event extends the union and every exhaustive consumer in the same change.

## ARCH-SUBSTRATE-011: Known facts are decoded once by their schema

A reader of a known fact decodes it once through its schema and reads typed fields.

Because: Hand extraction validates and discards, then derives again what the schema already defines.

## ARCH-SUBSTRATE-012: History crosses one strict-first recovery boundary

Historical facts cross one reviewed recovery boundary: strict parsing first, then only family-owned salvage rules, then typed degraded gaps that preserve chronology for bytes that stay unreadable, without inventing parentage or executable evidence. A retired version is not salvaged. Recovery never changes stored parentage. Recorded corrections apply in the same fold, so the one recovered and corrected history feeds both transcript display and provider context.

Because: Separate recovery paths for display and execution would let the transcript and the model disagree about the readable past.

Not: Separate tolerant readers for display and for provider context.

## ARCH-SUBSTRATE-013: Unreadable history is immutable and blocks nothing

A failed read alone is never a reason to rewrite, retire, delete, or replace bytes, for a reader or a migration, and recovery projects typed gaps around them. Passive reads do not mutate the store. A session-local decode or migration failure never blocks workspace startup, another session, or later appends, and the session catalog records it as a per-session error. Only a failure to open the project-wide store or the project directory is a startup failure, because no session boundary exists below it.

Not: Rewriting or deleting unreadable facts to repair a session.

## ARCH-SUBSTRATE-051: A stored format changes once, in the store

A release that changes the format of stored history ships one conversion, which rewrites the older rows when a project opens and before any reader runs. Readers know only the newest format. A reader of an older format stays only where a rewrite would destroy what the history proves, such as the replay of workflow control. The conversion is removed one month after the first release that no longer writes the older format.

Because: A project that opened once with the conversion needs no compatibility code in any later release.

Not: Readers of each older format that stay beside the current reader.

## ARCH-SUBSTRATE-052: A chat in a retired format is deleted whole

One declared list names the retired record versions. When a project opens, a chat that holds one of them is deleted with its subagents and workflows. The selection reads only record identities, versions, and parentage, so it needs no reader of the retired format, and it appends ordinary deletion marks. A failed read never selects a chat.

Because: A full disk, damage, and a newer build look the same as an old format to a reader that fails.

## ARCH-SUBSTRATE-048: Conversation damage is corrected once by one owner

One conversation-history owner decides every structural and semantic correction of a conversation. It records each correction once, as an appended fact, and only from final evidence. Readers never detect or repair damage; they read the corrected fold. Unreadable bytes keep their typed gaps instead.
Because: Repairs in each reader disagree, so fork, display, and model context saw different histories.
Not: Rewriting stored entries in place, or repairing history on every read.

## ARCH-SUBSTRATE-014: Notification history is the one disposable domain

Project and profile notification history is the one durable state exempt from the immutability of unreadable history, because it holds no user work, executable control, or replay evidence used outside notification presentation. Before runtime readers open the store, its owner folds the whole history strictly, and on any failure it discards the whole history and its sequence authority at once and starts empty.

Because: Malformed notification history must never block startup, and discarding it loses nothing a person depends on.

Not: Repairing individual rows, publishing a partial projection, or keeping sibling notifications.

## ARCH-SUBSTRATE-015: The rendered transcript is derived

Every agent transcript is derived at read time from its session's conversation and execution facts, and live output is an in-memory tail over the same logical transcript. No rendered-output cache, persisted output block, final transcript snapshot, or server-owned layout measurement is a durable authority or recovery source. A workflow has no transcript of its own, and its presentation contributes only header and navigation.

Because: A presentation copy makes convergence and repair load-bearing.

Not: A durable rendered-output index or a separate durable transcript for workflows.

## ARCH-SUBSTRATE-016: Projections are registered, held, and advanced

Every projection registers its lifetime with the projection registry. It is never built per call. Its key names its family and every id it closes over, and nothing else. A key part that the fold never reads splits one owner into duplicate folds. A held projection may start from a persisted fold of its own key and placement that proves itself current (ARCH-SUBSTRATE-003, ARCH-SUBSTRATE-046), then advance. A reader that does not feed a projection reads it by replay, which folds only new facts and sees other processes' commits. Only the owner that feeds a projection reads its current state directly.
Because: Rebuilding a projection discards its cursor and repeats history.
Not: Constructing a projection inside a request or change handler.

## ARCH-SUBSTRATE-017: Hot paths read live owners and do work bounded by the change

A hot path runs per store change, per fact batch, per tick, per live subscription, or per member of a loop. It reads the state its owner already keeps live instead of adding a durable reader. Its cost per change is proportional to what changed, never to member count or history length, and it advances a kept fold from its last position instead of reading an aggregate from its start. Only one-shot paths, such as an explicit person command, a migration, recovery, or startup, read an aggregate in full, and never once per item of a loop.
Because: A durable read per member inside a change handler is quadratic over a run and starves commits.
Not: A cache keyed by sequence that reads everything again when the sequence moves.

## ARCH-SUBSTRATE-018: The state Worker is the only primary writer

The state Worker is the only live owner and writer of a project's primary store. The executor opens no primary connection. Its reads of stored facts and content cross an asynchronous port to a read Worker, which holds a read-only connection beside the state Worker. Reads that guard a later write, and session commands, stay with the state Worker. The executor's local writes are a bounded transport buffer, and each atomic item commits in the state Worker and is acknowledged only after commit. Auxiliary Workers may hold read-only readers, but every write they make crosses the state Worker.
Because: Every connection competes for one database write lock, so a separate connection is not separate access.
Not: A second writer connection for maintenance or for the executor.

## ARCH-SUBSTRATE-059: A read beside the writer is never stale

A read that the read Worker serves observes every commit acknowledged or announced before its request was sent, from one snapshot. Its answer carries no store head. The read Worker opens the store after the state Worker and closes before it.

## ARCH-SUBSTRATE-060: The state Worker prepares its command folds in slices

After it opens, the state Worker brings the folds that its commands read current in the background, one bounded page per queue turn, and a waiting client operation runs first.
Because: A command that replayed a cold fold inside the queue held every commit and command behind it for up to 11.4 seconds.

## ARCH-SUBSTRATE-019: A local read is never older than the store at the call

A read that the executor answers from its local window of committed facts is never older than a read of the store at the time of the call. A foreign commit, a notification gap, or a detached transport re-anchors the window, a read that the window cannot answer exactly goes to the store, and a closed transport ends the window.

## ARCH-SUBSTRATE-020: Search and summary indexes and the fold cache are separate derived databases

The session-summary index, the conversation full-text index, and the projection fold cache are separate rebuildable databases derived from primary facts, which remain the only authority, and each belongs to its store's state generation. None adds an index to the primary store or work to the primary append path. The one exception is the primary store's request-id lookup index, which an existing store builds only while closed and exclusively owned. Index replay is bounded, yields between pages, and never blocks the reads that their Worker serves, and malformed history degrades only its own session's scope.

## ARCH-SUBSTRATE-061: The primary store keeps its index by session and type

The primary store keeps its index by session and type. Statements that pin no index read through it, and a release up to v0.1.7 builds it again at its next start.

Because: Without it, an unpinned read by session and type scans the whole fact table.

Not: Removing it for the space that it takes.

## ARCH-SUBSTRATE-053: A summary rebuild has one owner, which serves open sessions first

While the session-summary index rebuilds, the account's history Worker alone replays the whole history. It also answers for open sessions, the one in front first, without a wait for that replay. The same fold runs over only the facts of that session and its counted descendants, so its totals equal those of the finished index. These scoped totals are held in memory, advance with new facts, and end with the rebuild. An executor folds a session itself only when its own result needs exact totals.
Not: A second durable write path that marks single sessions complete.

## ARCH-SUBSTRATE-021: An oversized durable request is a local persistence refusal

Each complete durable request is measured before admission, and each durable payload crosses the state boundary once. An indivisible request above the limit is a typed local persistence refusal that states its size, the limit, and whether publication had started or settled. It is never reported as a provider failure.

## ARCH-SUBSTRATE-022: Session content has one content-addressed byte owner

One content-addressed store, keyed by session and content hash, owns every byte of large content that the history of one session references, such as recorded tool output. Facts and conversation entries carry bounded typed references. Content commits with the first fact that references it, or earlier under a hold, so a reference never exists without its bytes. Writers prove each reference at append and readers verify exact content when they restore it. Proven content belongs to its session and leaves the store with it, so no reference counting exists.

Not: A second byte owner for session content, or a separate lifecycle store.

## ARCH-SUBSTRATE-056: Staged content is held until a fact proves it

Content that commits before a fact proves it carries a hold in the hold store, written in the same commit. The append whose proof reads the content retires the hold. A hold is live while the executor generation that staged it is served, and staging the same content again renews it. Idle reclaim removes content whose hold is no longer live and that no other hold of its session names. Content that lost its facts, or that predates holds, is removed only by the whole-store scan of an exclusive store owner.

Not: Reference counts, or a scan of history beside a live project.

## ARCH-SUBSTRATE-063: Session content is readable compressed one release before it is written so

A session content row holds its exact text or one self-contained compressed frame of that text. One seam at the store's statements restores it. Every hash, size, budget, and reader states text, and no statement reads inside stored content. This release reads both forms and state generations 2 to 4, and it writes plain text only. A release that writes a frame first raises the store to generation 3. Generation 4 says that a build that does not know the projects' entries does not find all data of the project there, and its store can hold frames too.

Because: A build without this seam stops on a frame, so it must refuse the store instead.

Not: Compressing in the release that first reads frames, which leaves no release to go back to.

## ARCH-SUBSTRATE-055: Text that sessions share has one project-wide owner

One content-addressed store per project owns each system prompt section and each tool surface that a request records. Facts name a text by hash and size. The store records which sessions name each text, in the same commit as the naming fact, and proves each name at append. The erase of a deleted session removes its names and every text that no other session names. Readers restore and verify a text where they read its fact.

Because: Each agent repeats the same sections and tool surface.

Not: A text without recorded names, which only a collector that reads every fact could remove.

## ARCH-SUBSTRATE-023: Large display evidence is chunked and settled by closure

Large display evidence such as patches is stored as immutable bounded chunks in the session content store, and a settlement names a root only after its complete hash-and-length closure is proven. Per-file settlement owns applied evidence independently of the tool result, and every other record carries references, never another copy.

Because: Whole-patch rows are indivisible and unbounded, and a copy in a result becomes a second authority.

## ARCH-SUBSTRATE-024: In-flight state is a hold, not history

A value that exists only so that an interrupted operation can finish is an in-flight hold: one live version, never a fact source. If only the writing process reads it back, it lives in memory. If another process must finish the operation, it lives in a companion hold store beside the log, guarded against concurrent writers. A hold names each file kept outside that store. A hold is written before its protected action. It is retired in the same commit as the fact that records the outcome, even in another session. Deleting a session clears its holds and their files.
Because: Recording one live value as append-only facts accumulates unreachable revisions and then needs a second mechanism to delete them.
Not: Storing in-flight progress as fact revisions with a later terminal fact that only makes earlier rows unreachable.

## ARCH-SUBSTRATE-025: Every fact family declares its retention shape

Every durable fact family declares in one registry whether it is history or replace-only, and whether its facts outlive the deletion of their session. Read surfaces consult a history family's settled rows. They consult only a replace-only family's newest row, and its superseded rows are pruned as loss-free dead weight. A terminal fact that enriches the record is history. One that only makes earlier rows unreachable marks an in-flight hold, which does not belong in the log. An undeclared family is a defect, so no family accumulates by omission.

## ARCH-SUBSTRATE-026: Pruning whole retired families and compacting the whole store need an exclusive owner

Only an exclusive store owner prunes whole retired fact families or compacts the whole store: the Reclaim storage run or an explicit maintenance command. No path beside a live project does either. The erase of a deleted session still removes that session's retired rows beside a live project.

## ARCH-SUBSTRATE-057: A rebuilt primary store replaces the old one in one rename

A whole-store rebuild copies the store into a new file in the same directory and never rewrites the store in place. Its owner holds the store's write lock from before the copy until the swap, proves the copy, and flushes it to the drive. Then one rename gives the copy the store's name. An interrupted run leaves the old store whole, and the next open removes the unfinished copy. No backup of the old file stays.

Because: A rebuild in place needs free space for two copies of the live data.

Not: Renaming the old store aside first, which leaves a moment with no store.

## ARCH-SUBSTRATE-062: A write-ahead log returns to a stated size

Every Flywheel SQLite store states one size limit for its write-ahead log, so on each platform the log file returns to at most that size when the log starts over. A reader that holds a snapshot still lets the log grow until it ends.

Because: Without a stated limit, the log file keeps its peak size on Linux and Windows while the store is open.

Not: A truncating checkpoint while the project is idle, which stops writes for the whole busy wait while a reader holds the log.

## ARCH-SUBSTRATE-058: Reads of stored history are counted in memory

The store's read surface counts each fact row and content row that it returns to a project's state Worker, read Worker, and history Worker. The count is an in-memory increment by fact family and row age, and by session for a read that names one. It adds no durable read and no write to the store. Each owner reports its totals by session kind in one diagnostic record per hour with reads, at close, and when a window holds many sessions. No behavior reads the totals.

Because: A rule that deletes old history must rest on how often old history is read.

Not: A fact or a table for the totals, which makes a passive read write the store.

## ARCH-SUBSTRATE-027: Historical rewrites validate first and isolate failure

A migration rewrites history only after it parses and validates it, and it isolates failure per session. It preserves meaning, and byte identity where the format records it. A semantic adoption first decodes every candidate against the current schema. Then, before any reader opens the store, one transaction rewrites the candidates and appends the fact that states the adoption. A failed adoption refuses the whole workspace and completes nothing.

## ARCH-SUBSTRATE-047: A stored fact shape changes in place only by adoption or a representation-only pass

Inside a readable state generation, a stored fact shape changes in place only by semantic adoption or by a representation-only pass. Neither form permits reader fallbacks, ad hoc repair during replay, or a semantic rewrite without recorded evidence. A representation-only pass preserves meaning and records each rewritten page with its evidence. It leaves unreadable rows untouched. Readers need only the current format after the project opens.

## ARCH-SUBSTRATE-028: An open with nothing new runs no migration pass

A module's historical migrations declare their phase and order. The kernel records which passes have examined history up to which position, so an open with no new fact and no new pass runs no pass.

## ARCH-SUBSTRATE-030: An unknown state generation is refused, never emptied

A release opens only the storage generations that it knows. An older, newer, undeclared, corrupt, or unreadable generation is refused by name before any reader or writer opens the store, and its layout stays untouched. The refusal names the generation and the action that the person can take.

Because: Emptying a store on the word of a manifest or a failed parse would delete user history on a reader bug.

Not: Replacing an older generation with an empty one.

## ARCH-SUBSTRATE-031: Session retirement requires a complete proof

Startup retires a damaged session only when strict metadata replay fails, no tombstone exists, no recoverable session identity exists, and no metadata is newer than the running binary; any false condition preserves the exact bytes. Artifact deletion precedes the store transaction, and the next startup retries an interrupted retirement idempotently.

Not: Claiming atomic publication across the file system and the store.

## ARCH-SUBSTRATE-032: Recovery claims at open and repairs lazily behind a write gate

At project open or generation close, the state Worker identifies recovery from proven-gone owners without writing or replaying conversation history. Sessions stay active until repaired and then rest unless they continue. One gate repairs each session before its first append or guarding read. Remaining repairs run in the background. Other sessions check ownership and pending work at load and may defer repair until first dependent use. With verified restore points, recovery reads changes, requested windows, and relevant evidence. Missing or stale proof requires rebuilding from the log. Unreadable sessions do not continue.

## ARCH-SUBSTRATE-036: Accepted input is durable before a reader sees it

Accepted session messages, queued person messages, and accepted completion notices are each held durably before any loop reads them. The append that consumes one retires its hold in the same commit, so a crash never loses or duplicates accepted input. Input that arrives while a turn runs enters one next-turn mailbox that is consumed only after the current save point. Duplicate suppression keeps only a process-local hash.
Not: A second durable message ledger for deduplication.

## ARCH-SUBSTRATE-037: Crash recovery records actions, never unfinished prose

In a durable session, each tool input commits before its handler runs. Results and file mutations commit as they happen. Recovery records actions, not unfinished prose. The interruption boundary identifies one record even with concurrent recovery. Recovery never replays a recorded tool call. One case differs: a script that a planned replacement saved starts again a call that only reads and that the replacement cut before it had an outcome. A committed input without a recorded outcome leaves the outcome unconfirmed. Flywheel never promises exactly-once delivery for external effects.

Not: Adopting the partial turn, which needs ownership gates and races across processes.

## ARCH-SUBSTRATE-038: The conversation is the retry ledger

The event-sourced conversation is the ledger of what already ran. A retried attempt or turn resumes by replaying committed state and never runs it again, and a tool call whose result is committed stays in replayed history and is not executed again.

Because: A parallel record is a second source of truth for what already ran.

Not: A separate idempotency key, dedup record, or attempt resumed marker for work that the conversation records.

## ARCH-SUBSTRATE-040: Durable process records name a process by kernel identity

Every durable record that names a process stores the pid, the kernel start stamp, and the boot where the platform has one, never the process group. A process that cannot read its own identity still takes its locks and loses only protection against pid reuse. Records are published whole, so no writer leaves an empty claim or holder.

## ARCH-SUBSTRATE-041: Notification history is append-only facts with one projection per aggregate

Notifications are durable presentation history in append-only aggregates owned by the project-notifications module: one per project, and one per auth profile in the account store. A producer declares each condition's scope, and a condition about a provider account or an auth profile is profile-scoped. Raised, resolved, and dismissed facts are the sole authority, and one strict projection per aggregate is its only mutable runtime representation. Clients and other consumers never persist notification status or copies of its presentation.

Because: A mutable current-notification table loses causal history and makes retries ambiguous.

Not: A mutable current-notification table.

## ARCH-SUBSTRATE-042: A notification episode is separate from its condition

A producer gives each condition one stable, secret-free source identity. Each raise of an inactive source records one episode with its own immutable identity and timestamps. Raising a still-active source is an idempotent retry that answers the active episode. Resolution and dismissal are independent observations that each name the source and the exact episode, and resolution frees the source, so a recurrence is a new episode. Visibility depends only on dismissal and a fixed lifetime from creation, and expiry is a read-time predicate that never appends a fact.
Because: Expiry is fully derivable from immutable creation time, and one status field would make resolution and dismissal mutually exclusive.
Not: One status field that holds resolved and dismissed, or an appended expiry fact.

## ARCH-SUBSTRATE-043: Notification replay is strict and writes are sequence-guarded

The notification journal replays its aggregate strictly and stops on malformed facts, sequence gaps, duplicate active sources or episodes, and transitions with no exact raised target. Every write is guarded by the next aggregate sequence, and a conflict reconciles the unread suffix before any new decision, so retries and concurrent writers behave deterministically.

## ARCH-SUBSTRATE-044: Crash recovery invents no turn and gives no standing orders

An incomplete assistant message from a dead process stays canonical history at a continuation or tail boundary, without an invented user turn. Its interruption record separates tools with a recorded result from tools that were only called, and a turn that stopped on a question gets no such record. Restored queued user words return as user entries, and restored background notifications return as model-visible system entries. Saved execution state decides whether a recovered turn continues. A history entry cannot start it on its own (ARCH-SESSIONS-039).
Because: Claiming that a call without a recorded result ran would steer the resuming model to skip work that never happened, and a standing order to continue would outlive its turn.

## ARCH-SUBSTRATE-045: The kernel orders migrations and modules transform

The kernel owns the order in which historical migrations run and the exclusion of the workspace while they run. Each module owns only the transformation of its own facts and never schedules or locks history itself.

## ARCH-SUBSTRATE-046: Every rewrite of stored facts advances its scope's rewrite generation

In the same transaction as any update or deletion of a fact, the primary store itself advances the rewrite generation of that fact's aggregate and family. So no maintenance, migration, or recovery path can skip it. Deleting an aggregate always advances its generation. A derived database that reuses folded state proves that its scope's generation is unchanged since its first folded fact. It ignores a deletion of rows of a replace-only family inside a living aggregate. Such a deletion removes only rows that no fold keeps, which are superseded rows and versions that the current code cannot fold.
Because: A rewrite path that must remember to announce itself is one forgotten line from a silently stale cache.
Not: An appended statement fact per rewrite, which representation-only passes and history discards do not write.

## ARCH-SUBSTRATE-049: Every stored fact reaches every reader

A writer that records many conversation entries splits them into bounded facts in one atomic write. A read that asks for one fact always receives it, also when the fact is larger than the request budget. A stored-fact broadcast is sent in bounded ordered chunks.
Because: One fact larger than a read or message budget stops every fold of its aggregate and every scan that crosses it.

## ARCH-SUBSTRATE-050: Erasing a deleted session keeps its identity

Facts of a deleted chat are erased in bounded state operations, newest first, only after its whole deletion has settled. Deletion markers, sequence records, and families declared to outlive a session stay. So a deleted id is never reused, and a reader between two steps sees a deleted session, never a damaged one.
Not: Deleting the whole aggregate, which holds the write lock for the whole cascade and frees the id.
