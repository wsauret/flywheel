# Tools Architecture Intent

This file states how Flywheel executes tools safely, owns the external processes they start, and mutates files.

## ARCH-TOOLS-001: Every tool call crosses one dispatch boundary

Provider-originated tool calls and Code-originated nested calls pass through one shared admission, liveness, execution, publication, and observation boundary with the same gates. Foreground, background, subagent, and workflow contexts create no alternate execution policy, and asynchronous result delivery is never permission to bypass the boundary.

## ARCH-TOOLS-002: One registry and one request plan decide the offered tools

The tool registry is the canonical tool inventory. One request planner turns it into one immutable plan per request. That plan is the only source of prompt inputs, dispatch, code adaptation, and history projection. No consumer copies the tool map or builds a second registry. A model-specific tool contract is a separate registration that shares one logical identity with its siblings. Only the model interaction profile pairs a model with a tool name. Provider wire presentation is a pure projection of the plan. It cannot add an omitted tool, rename or reshape a planned tool, or replace the executable map.

## ARCH-TOOLS-003: A tool input schema root is one object

Every tool input schema has one object schema at its root. Variants are one flat object with a discriminating enum field, and the handler enforces the requirements of each variant. Request planning refuses to materialize any other root.
Because: One major provider rejects a request whose tool schema root is not an object, so every session on that provider fails at its first message, while another provider tolerates it and hides the defect.
Not: A union root such as oneOf, anyOf, or allOf.

## ARCH-TOOLS-004: Concurrency safety is declared, never defaulted

Every runtime tool declares whether its calls may overlap, with no default. Safe calls overlap within a bounded per-attempt budget. An unsafe call that names its mutation targets reserves their canonical physical paths and overlaps any call with a disjoint reservation. Any other unsafe call, including one with invalid input or no usable target, waits for active calls to drain and runs alone. Calls are served in arrival order, and a later call never overtakes a queued one. A script's streamed response holds no permit, because the script can make other calls while it reads the body.
Because: Either default silently grants a semantic property that no tool author chose.
Not: A default concurrency classification.

## ARCH-TOOLS-005: Serialization exists only for provable local conflicts

Flywheel serializes only where a local conflict is provable and silent: file mutations serialize per target path, because a same-file write race corrupts without an error. Shell commands and network tools are concurrency-safe, because each shell call is an isolated owned process and remote services own their consistency, so residual conflicts fail loudly in the call's own output. The concurrency cap is load control, never a claim of independence, and per-resource locks supplement attempt-level admission but never replace it.
Not: Serializing every tool, which forfeits bounded parallel reads, searches, and subagents.

## ARCH-TOOLS-006: Every duration has one owner

The shared dispatcher applies an inactivity watchdog to every ordinary tool. A timeout aborts the owned execution and returns a model-readable result with the tool's own account, so the turn never freezes. A tool opts out only by declaring an unbounded duration and naming another owner, such as a user-input wait, a command's own deadline and cancellation, or the Code Mode host's clock. The declaration transfers timeout ownership and never permits an ownerless wait. Flywheel raises any third-party client timer past every Flywheel owner. An agent's soft timeout on managed work returns control without changing the work's lifetime.

## ARCH-TOOLS-007: Each agent loop observes repeated call sequences once

Every agent loop owns one repeated-call observer that checks each tool batch. A repeated identical call sequence produces a private runtime notice that requires a different approach, instead of silently consuming the remaining budget. A wait that parks on live work does not count. The observer starts its history again at each person message or Resume. The workflow budget-awareness and context-pressure observers also check each batch, except in the save round of a compaction, and speak through the same channel.

## ARCH-TOOLS-008: The module execution gate changes behavior, not ownership

One module execution gate runs after input validation, deterministic execution policy, capability admission, and concurrency admission, so no stale, disabled, refused, invalid, or unadmitted call reaches it. It reads only immutable normalized call data and its runner's enabled module runtimes, with no effect authority. It allows the unchanged core path or vetoes with a complete reason. A gate failure refuses the call. The gate cannot run the tool itself, publish, launch processes, dispatch nested calls, hold permits, or bypass earlier admission.
Not: Treating the gate as an approval step or as containment.

## ARCH-TOOLS-009: Code Mode is an ordinary tool whose nested calls admit separately

Code Mode's outer invocation holds no concurrency permit, and each nested call enters the ordinary safe, reserved-path, or exclusive admission independently. Nested calls resolve only against the callable map, grants, gates and execution directory of the request that launched the script, throughout its run. The interpreter grants no ambient filesystem, network, process, import, timer, or evaluation capability, and its Worker isolates the executor's event loop without being a sandbox. A file or network global is a nested call under another name. An import names only a global that the program already has. Script admission is bounded separately from shell admission.

## ARCH-TOOLS-064: Native script calls share the direct tool boundary

The request plan offers eligible native tools directly and to scripts. A tool, or one action of a tool, is unavailable to scripts only when its registration states the reason, and the nested dispatch boundary returns that reason. A native tool can have a registration that only scripts reach, which carries the tool's identity, grant and refusal. Each nested call keeps its direct permissions, publication rules and transcript evidence.

## ARCH-TOOLS-083: A function that only scripts call registers like a tool

A module registers a function that only scripts can call as a script-only registration in the tool planner. The call enters the same nested boundary as every other script call, with the same evidence, row, grants and gates. No agent receives it as a direct tool. agent() is the script-only form of the subagent tool. The subagents module owns it, and it exists only for an agent that may call the subagent tool. An answer schema that a script gives goes in the child's task turn and is checked at its handoff (ARCH-CONTEXT-018).

## ARCH-TOOLS-085: Data crosses beside the record

File bytes, request bodies and header values cross between a script and its nested call beside the recorded input and result, in memory or over the connection of a cloud machine. The record holds the path or address, the method, header names, sizes, a content hash and how the transfer ended. Content enters the conversation only when the script returns or logs it.

## ARCH-TOOLS-086: A script's model call is one nested call

llm() is a script-only registration that Code Mode owns. Each attempt of a call runs one request through the one-shot runner under its own purpose and role. The session of the calling agent owns its accounting. Each request that a call sends, a provider retry included, charges the calling agent's request budget before it is sent. The script's text is data for the model, never instruction for Flywheel. The call is safe to repeat.

## ARCH-TOOLS-087: A script's network request is one nested call

A script's network request is one nested call. The call lasts from its admission until its response body ends. The computer that runs the agent's commands performs the request. The host answers the script when the headers arrive, and settles the call with its status and size. Ending the script ends the request. A script can make network requests exactly when its agent may run shell commands.

## ARCH-TOOLS-065: A script returns one result to the model

The model receives one script result with selected output, diagnostics and the images that nested calls returned, in call order. The completion notice of a background script holds the same text and names each image as a saved file. Nested calls add no messages of their own.

## ARCH-TOOLS-079: A script's call waits for its message no longer than the script's calls live

A tool that starts only after its assistant message commits waits for that commit also when a script calls it. The wait ends when the script's calls close, so a message that never commits cannot hold a turn open.

## ARCH-TOOLS-066: Script data follows committed results

Code Mode owns script data semantics. The conversation records each accepted change with the tool result of a script that returned or failed on its own inside its call, and derives the active values by branch ancestry in call order. Each change states the final value of everything that the scripts of its request touched so far, so a later change never depends on whether an earlier one was accepted. The Worker receives only the invocation snapshot. Saved values never enter model context automatically, but an error can name them.

## ARCH-TOOLS-077: No Worker keeps the variables of a chat

Each script restores its variables from the saved values of its branch, runs, and saves them again. The Worker then drops them, so any Worker can serve any chat.
Not: A live script session for each chat, because a restore and a save take only a few milliseconds.

## ARCH-TOOLS-078: A failed result changes private tool state only when its tool says so

A tool result that reports an error drops the private change that its call proposed, unless the tool marked that change as one that outlives the error. An interrupted or blocked result never carries a change.

## ARCH-TOOLS-075: A script passes its arguments as data

A value crosses from a script to a host function only as a copy. A promise inside an argument is awaited first. The host function decides what a program function inside an argument means: a tool call leaves it out, and a save of script data refuses it. A value with no useful data form is refused with a message that says how to pass it.

## ARCH-TOOLS-076: One pinned interpreter runs Code Mode

Code Mode's language is one external interpreter package, pinned to an exact version. Flywheel's own layer supplies the tools, the search, the storage, and the result text. Code adapted from another project lives inside that layer with its notice and a drift test. Every agent's scripts get the same constant set of globals.
Not: A second script runtime package around the interpreter, because Flywheel controls its own dependencies.

## ARCH-TOOLS-010: The shell write-target guard catches mistakes and contains nothing

In every execution mode, every tool that runs arbitrary commands applies the tree-safety, forbidden-Git, write-target, and read-only rules through one analyzer that enforces the allowance of PI-AGENT-068. The analyzer places write and delete targets statically before any process starts, loads lazily, and never decides tool availability. When analysis cannot load or complete, the command runs, the failure records once, and independent command restrictions still apply. A module rule that protects paths adds no command patterns and applies its own admission to the analyzer's placed targets. The shell's own rule refuses a target that the analyzer cannot place.
Because: Shell syntax routes around command patterns, so only resolved targets of recognized effects support a decision.
Not: A hardcoded command deny-list.

## ARCH-TOOLS-054: Command redirection covers only the tools it names

Command redirection toward first-class tools applies only to the tools whose affordances it names.

## ARCH-TOOLS-011: Read-only follows the persona's own grants

An agent is read-only exactly when its own persona grants neither the edit tool nor the write tool. Dispatch derives the mark from the resolved persona, which stores no extra field. A read-only agent's shell uses the shared write-target analyzer, admits only its scratchpad and device sinks, and refuses declared mutating commands. Its shell tool keeps the shared schema and description, so all agents share one prompt-cache prefix. Read-only limits only its own calls. Its subagent grants, and for a workflow agent the trial advisor default (PI-AGENT-044), decide which children it may dispatch. Each granted child keeps its persona's tools.

## ARCH-TOOLS-012: One publication path owns every file mutation

Edit presentations, the write and image tools, script file writes, declared mutating shell commands, and cloud machine landings publish to the project through one path. It admits current state, prepares the durable operation, publishes under compare-and-swap, verifies readback, and settles facts. Parsing and planning turn text and caller-owned snapshots into bounded plans, but never take a filesystem path or hold write authority. File content never publishes through a final symbolic link or reparse point. Publication and Git attribution key on each target's physical identity, while tool output and history keep the logical path. Attribution rejects results outside the selected repository.
Because: One owner of filesystem authority is what lets two edit grammars and shell landings share one race guard, one record of changes, and one recovery.

## ARCH-TOOLS-013: Only Flywheel's own state is created owner-only

Files and directories that hold Flywheel's own state are created owner-only. A tool mutation of a project file applies no Flywheel permission policy of its own.

## ARCH-TOOLS-014: A multi-file mutation publishes a verified prefix and never rolls back

A multi-file mutation fully preflights before it publishes anything, then publishes in planned order and verifies each item before the next begins, and a move publishes its destination before it removes its source. Every failure therefore exposes an exact committed prefix. Prepared intent never proves that an item published, and preflight never makes separate publications atomic; only durable publication evidence proves a file effect.
Because: A cross-file rollback can overwrite user work that landed between publication and rollback.
Not: Cross-file rollback on partial failure.

## ARCH-TOOLS-015: Recovery reconciles only the item that might have landed

After a crash, at most one item of a multi-file mutation can be in doubt. Recovery reconciles only that item and retires the remainder unpublished. It settles the item as not applied only while the exact retained precondition still holds, and otherwise as indeterminate without attributing a change, because matching bytes do not prove that this publication produced them. Plans hold proof metadata and evidence references, never inline file or patch bytes.

## ARCH-TOOLS-016: Stale-read warnings never block an edit

Each agent loop keeps, where its tools run, one in-memory ledger of what its reads and searches showed. A publication warns when its target was never read, changed since the read, or was read only in a part that misses the replaced lines. The warning never blocks, and a verified publication refreshes the ledger. The one exception is write: it replaces an existing file only at its ledger-verified version, because it discards every line the agent did not supply. Read and search output carries ordinary line numbers and creates no editing protocol; its only authority is that version check.
Because: Flywheel has no approval gates, and compare-and-swap already refuses the one race that corrupts silently.

## ARCH-TOOLS-018: Streamed-edit validation is advisory

One lazily started, runtime-owned validation worker serves every runner of a runtime generation whose files are on the project's computer, with globally bounded input and per-input scopes that retire with their tool input or attempt. It captures read-only snapshots and never retains path authority, publishes bytes, acquires a mutation permit, or contributes a precondition. Unavailable, failed, late, or retired advice never refuses, delays, or changes a call, and final planning, compare-and-swap publication, readback, and settlement remain the only authority. Runtime disposal awaits the worker's creation and termination, so no worker outlives its generation.
Not: One validation worker per runner, turn, or tool call.

## ARCH-TOOLS-019: Attribution observes settled publications and owns no outcome

Attribution receives only mutations whose durable publication settled, as one immutable job offered at the exactly-once terminal boundary and never awaited. A call with no changes offers nothing, and a partial publication offers only its settled prefix. Attribution state is operation-scoped memory, never a durable fact or a tool-result field, and it never changes, delays, or replaces a tool outcome.

## ARCH-TOOLS-020: Only a declared mutating shell command lands its file changes

A declared mutating command runs in a private copy of the project as it was when it started. An interrupt or Stop discards what has not landed. The command lands only its accepted file-content changes, with the real project root wherever it wrote the copy's root, and removes each directory it removed once empty. Its evidence names each removed directory once and records, within budget, its writes to the session folder, which it shares and never publishes. Plain shell commands, and every command of a headless runtime, write in place and enter no file-change record or attribution of their own.
Because: Agents of one chat can share a worktree, and a private copy is the only way that another agent's concurrent writes never appear in the command or get attributed to it.
Not: Diffing the worktree after a command, which attributes concurrent work to it.

## ARCH-TOOLS-088: One tool call records file-change evidence within a budget

One tool call keeps diffs for at most 100 files and 1 MiB of diff text, published project files before session-folder files, and lists at most 1,000 changed files. Files beyond the list are counted. A session-folder file beyond the list is judged by its fingerprint, with no bytes read.

## ARCH-TOOLS-053: A session reuses its mutating-command copy only from a clean, settled state

A session keeps its copy between its mutating commands. Before each command it resets every entry that differs from the project and removes what the previous command left. It never reuses a copy that another command uses. It never reuses one whose command was interrupted, rejected, or handed over, or whose landing did not finish. Nor does it reuse one whose refresh failed or found its directories replaced, or one whose command may still have a running process. Where the host allows, Linux runs each mutating command in its own process namespace, so every process it starts ends with it.
Not: Reusing a copy across sessions.

## ARCH-TOOLS-104: A private copy is deleted where macOS reports no file events

On macOS, a private copy is renamed into a sibling folder whose name the system's file-event service ignores, and is deleted there. When the rename fails, the copy is deleted in place.
Because: Deleting a copy in place sends one event per file, which loads the service that every program's file watching depends on.
Not: Running the command in the ignored folder, where file watching silently stops working.

## ARCH-TOOLS-061: The session-folder before-image holds no large file

The before-image of the session folder clones no regular file larger than 16 MiB. It records only that file's fingerprint, and a change to the file enters the evidence as omitted for size, with no bytes read.
Because: A clone of a large file holds its disk after the session deletes the file, until a later command refreshes the copy.
Not: Discarding the whole before-image after each command, which mirrors the whole scratch folder again for every command.

## ARCH-TOOLS-021: A mutating command's copy never publishes repository state

A declared mutating command's copy never publishes Git objects, the index, HEAD, refs, or stash. Repository writes run as separate calls without the declaration. A Git wrapper ahead on PATH refuses repository-write modes before they run. A semantic repository check before any file publication rejects detected changes and keeps the copy for recovery. Read-only Git stays allowed. On macOS and Linux an operating-system write guard also protects the real tree, its registered worktrees, and its Git directories while the copy runs. The boundary is cooperative, not containment.

## ARCH-TOOLS-022: Every external process launches through an owned authority

Every ordinary external process starts through one owned launch boundary whose launcher scope is the whole launch capability that a caller holds. Persistent survival uses only the dedicated persistent-process authority, and raw platform launch stays inside a small fixed set of launch authority modules that a repository check enforces. The browser handoff is the one transfer outside Flywheel: its opener is owned as a bounded process, and only a plain http or https address reaches it.
Because: An external process bypasses its lifecycle owner when any other code launches it.
Not: A direct platform spawn or shell wrapper in ordinary production code.

## ARCH-TOOLS-023: A launch is a container owned before its payload runs

An ordinary launch is an addressable platform container, never a single process id: a process group led by a per-command supervisor on macOS and Linux, and a job object on Windows. On every platform the guardian adopts the container before the supervisor admits the payload. Otherwise the launch is refused and the payload never starts. On Windows the supervisor already runs inside its job object before adoption, so a refused ownership ends everything that job holds. The supervisor passes the launcher's own streams to the payload, so no payload byte travels through it.
Because: A payload's exit is not its container's end, and a process id is recycled.
Not: Killing or tracking a command by its root process id alone.

## ARCH-TOOLS-024: Ownership ends at proven emptiness, and release precedes publication

Every owned process settles in one order. The caller closes its inputs and admission. The container is escalated with a grace before forced termination of proven members, and then reaches proven emptiness. Readers drain, the ownership lease is released, and only then is the result published. Emptiness, not the leader's exit, ends ownership: process-group membership on macOS and Linux and job membership on Windows. One absolute grace bounds a whole close. Reaching it with containers still held is an explicit unsettled outcome, never a quiet success.
Because: Releasing before publication means a caller that reuses a process id or starts a replacement never races the guardian's kill list.

## ARCH-TOOLS-025: A guardian outside the host owns containers across host death

A process guardian outside the host holds every ordinary container's lease, so a killed host leaves no ordinary work on its computer. On macOS and Linux it records each lease durably before it answers. The next guardian ends what a hard kill of every owner left. Only the kernel's report that the guardian exited proves its death and ends that guardian's work. A failed control channel to a live guardian ends no lease. The host ends that guardian instead. One guardian runs at a time. The next launch starts a new one, so tools launch again with no service restart.

## ARCH-TOOLS-026: Process ownership decisions read only kernel facts

Every liveness, identity, and membership fact that an ownership decision rests on comes from the kernel of the computer that runs the process, and no such decision starts a program. A fact is proven absent, proven present with a matching or different identity, or unanswered. Only an absence or a different identity changes ownership. An unanswered check never ends or releases work and never reads as absence. An admission that must decide at once refuses with the true reason. Each streak of unanswered checks is recorded once with a count of its repeats.

## ARCH-TOOLS-027: The container mark reaches descendants that leave the group

On macOS and Linux every launch marks its environment with its ownership token, and every process that the command starts inherits the mark. A stop, an end, and a guardian's sweep also reach marked processes that left the process group. A natural payload exit settles the group alone, so an intentionally detached server keeps running. A launch can require strict descendant settlement instead, which nested launches inherit and cannot weaken. A process that clears its environment, or that a service manager starts, leaves this boundary. Flywheel never claims that the mark contains a hostile command.

## ARCH-TOOLS-028: A stop hold delays every end but an explicit kill

A launch may declare a bounded stop hold for a payload that a signal at the wrong moment would damage. The hold travels with the launch to the launcher, the supervisor, and the guardian lease. One emptying path honors it for every end. No stop, close, crash recovery, or sweep signals the container while the hold stands within its bound. Close and exit deadlines grow by the longest hold they cover, and only an explicit kill command ignores holds.

## ARCH-TOOLS-029: Launch capability is scoped and closes with its owner

A launcher scope closes with the owner that opened it, ends every container it still holds, and refuses every later launch, and a nested scope closes with its parent. A scope can narrow itself to required background scheduling, which every nested scope inherits and none can widen. A close reports what it proved: a container it cannot settle stays held with its reason, and a runtime generation is replaced only after its closure proves it empty.

## ARCH-TOOLS-030: Foreground command ownership transfers only explicitly

A foreground shell command stays in its tool call until it settles or the turn aborts. It leaves earlier only when the person detaches that exact call, it reaches the foreground hold cap, a planned replacement moves it, or the next runtime adopts it on a cloud machine (ARCH-TOOLS-095). Registration with the session registry is the ownership linearization point: before it, a turn abort ends the container, and after it, the session owns the process, readers, and result. A process that settles first completes as a foreground call and never becomes background work, and transcript controls follow the current owner.
Not: Implicit detachment as a consequence of a tool returning.

## ARCH-TOOLS-080: A script moves to the background like a foreground command

A script starts in the background on request or moves there at the foreground hold cap. Until registration with the session registry, a turn abort ends it. After registration, only the agent's process control, a pause of the agent or session close can stop it. The registry tracks a background script as owed work (ARCH-TOOLS-031), outside the client list, and delivers its result once as a held notice. A command the script waits for has no hold cap and is never listed separately, also after replacement.
Not: A second job registry for scripts.

## ARCH-TOOLS-081: A waiting script holds no Worker

A script that only waits on its nested calls is suspended to bytes in executor memory and returns its Worker and its admission slot. It takes any Worker when a reply that it has not received arrives. The host owns each nested call across the move, so no call starts twice. A script that cannot be suspended keeps its Worker.

## ARCH-TOOLS-082: The host owns the clock of a script

The host counts the time that a script holds a Worker and ends a script that exceeds the limit. The time that a suspended script waits does not count. A timeout that the script states is a hard deadline that includes its waits. A limit on nested calls ends a script that never stops calling. A call that starts a subagent does not count, because the child queue bounds it.
Because: The interpreter cannot interrupt one long operation of its own, so only the host can end every script.

## ARCH-TOOLS-074: A script never reads a moved command as its result

A planned replacement stops every script before it moves a foreground command that a script waits for. From then on the script gets no answer and takes no step, so it never reads the move as the command's result. A saved script gets the command's real end from the next build. A script that cannot be saved ends with an account of the calls that it made, and its commands report to the agent.

## ARCH-TOOLS-090: A saved script is one hold that its conversation claims once

A script that a planned replacement saves is one in-flight hold (ARCH-SUBSTRATE-024), never a second ledger. One host of its conversation claims the row in place, and the write that records the script's end retires it. A host that finds a claimed row reports the script once and never runs it. The host, not the interpreter, answers every open call. Code Mode owns the row's payload and the private file, which no session directory and no copy of the project holds. A script that holds a recognized secret, or that cannot be saved or read, ends with a report.
Not: Saving a running script regularly so that a crash can continue it, because a state older than its last call would repeat that call.

## ARCH-TOOLS-091: A continued script never gains a tool

A script that continues after a replacement keeps its launch directory and only those of its launch-time tools that its agent's current definition still grants. A tool that is no longer granted answers with a refusal, and so does an external tool whose server is not provably the server of the launch. When the permitted set cannot be proved, the script ends with a report.

## ARCH-TOOLS-031: An agent's background command is owed work

A command launched in the background transfers to the session registry at once. Every tracked command an agent starts is owed work until it ends. The turn's park, the pending-work reminder, a bounded run's completion, and handoff readiness all wait for it. The session owns a person's command independently of agent work. Its completion updates the transcript without entering the agent's mailbox. An agent command that must run on after the agent stops waiting persists after Flywheel exits, untracked. The close of its scope ends a background command like any owned work.

## ARCH-TOOLS-059: A watch is a tracked command whose output is its event stream

A watch is an owed tracked background command (ARCH-TOOLS-031) with a deadline, started through the shell tool. The reader of its output delivers complete lines as keyed notices through the held background-notification path. A notice's key is the output position where its lines end, so the conversation is the ledger of delivered output, and a successor after a planned replacement continues from the last delivered position. Delivery advances only while the chat can take a turn.

Because: A position in the output is a key that a repeated delivery cannot change.
Not: A separate watch tool, a filter language, a second process registry, a listener that outlives its chat, or tool limits by turn origin.

## ARCH-TOOLS-063: The shell tool's summary leads its input

The summary is the first field of the shell tool's schema and is advertised as required, so a model writes it before the command and a row can show it while the command streams. Validation accepts a call without it. The row presentation carries the summary beside the command detail, and every surface that names a command reads that one value.
Because: A model writes fields in schema order only when the field is required.
Not: A refusal for a missing summary, a summary derived from the command, or a per-client rule on which text a row shows.

## ARCH-TOOLS-033: An explicit timeout is a hard deadline across every transfer

A command's explicit timeout is bounded and starts at launch. It counts only the time that its container is not held for processor time (ARCH-TOOLS-051) and its cloud machine is not suspended. It stays the hard deadline after a registry transfer and across a build handover. At expiry it ends the container and publishes only after settlement. Without an explicit timeout, a transfer adds no deadline.

## ARCH-TOOLS-034: Persistence is admitted only by explicit authorization

No background request, foreground cap, detach, replacement handover, or close implicitly admits persistence; only the authorization that PI-AGENT-047 states does. Disabled policy omits the persistence opt-in from the tool schema and rejects a stale request, and a platform without a persistent contract, such as a cloud machine, refuses before any launch. The command-line host owns the persistent-process manager, while the runtime composition, every runtime generation, and headless runs hold ephemeral clients, and closing a client never releases persistent work.
Not: Treating detachment, session leaders, double forks, or service-manager registration as managed persistence.

## ARCH-TOOLS-035: A spool is removed only when every holder is proven gone

A persistent launch records each spool holder, the launcher and the writer, by process id and kernel start identity before its payload is admitted. A spool is removed only when every recorded holder is proven gone. Either the launcher that reaps its writer or the next persistent launch's sweep of the per-user spool root proves it. Otherwise the spool stays.
Because: A writer cannot see its own end, since a killed process runs no cleanup and the writer does not know its output is a spool.
Not: The writer removing its own spool.

## ARCH-TOOLS-036: Each platform's process guarantee is stated, never assumed

macOS and Linux guarantee process-group ownership by the container mark, proven through kernel group membership. Windows guarantees a job object that precedes its payload, ends with its last handle, and admits no breakaway. A persistent Windows process, which no handle may hold, stops by a bounded tree walk checked by creation identity. That stop can report unsettled. Background priority only lowers scheduling preference and claims no affinity, reservation, or quota. A processor hold stops a container's payload processes and claims no reservation or quota either. Hostile escape requires an external sandbox. No document or test claims parity the platforms lack.

## ARCH-TOOLS-037: Supervisor diagnostics never enter command output

A command supervisor sends its diagnostic records through its control channel, never through the payload's output streams, and the process that launched it relays each record once to its own log. Payload bytes stay unchanged, including text that resembles a diagnostic record.

## ARCH-TOOLS-038: Package files are read only under declaration and containment

Skill load and resource actions are read-only and concurrency-safe. Load returns a package's instructions, and resource returns one file that the loaded package declared. Each read must name a declared path that still resolves to a regular file inside the package. It returns one bounded, strictly decoded window of the opened file, paged by offset and never truncated or handed to a general file read. The child-run action runs only a declared script of a package that the attempt's orchestration grant names. It first proves the script bytes still match the admitted identity. Package text never grants that permission.
Because: An installed package is third-party content whose tree can change between discovery and read.

## ARCH-TOOLS-039: Autonomy and containment are separate

Flywheel has no general allow, ask, or deny policy language, per-tool approval, or bypass mode. Prompt guidance, command redirection, write-target analysis, the read-only rule, skill scope, the module execution gate, and workflow launch confirmation are mistake guards or domain decisions, never containment. Recorded facts give accountability after execution, not prevention. Containment comes only from an external environment boundary, and a change to this model requires a new architectural decision based on a different audience or deployment requirement.
Because: Pre-invocation approval conflicts with hands-off operation and cannot contain an agent that runs arbitrary processes.
Not: A general pre-invocation approval system or a hardcoded command deny-list.

## ARCH-TOOLS-067: The macOS acceptance harness restricts agent shells

The macOS acceptance harness supplies an operating-system restriction for agent shells and their descendants. The shell launcher combines it with any worktree protection and refuses to run without it. The restriction excludes trusted provider and browser handoffs.

## ARCH-TOOLS-040: A preview budget never truncates the returned value

A preview budget limits only what a preview shows. It never truncates the value a tool returns. The ordinary tool-output boundary retains an oversized result. A tool that drops part of its output marks each dropped run where it occurred, counted against the original. It hands that boundary the full payload, or a file it already retained with its measured size and digest. Only that boundary names the recovery file. A bounded window of a file that the caller pages is not a dropped output.

## ARCH-TOOLS-041: Workspace traversal follows directory links and stops at protected roots

Agent workspace listing and directory search follow only directory links and never admit linked regular files to walked content search. Runtime assembly derives one set of protected roots, the credential-bearing account storage. Discovery stops before it enters a protected root through a link, but an explicitly requested root stays reachable. Walks leave out the pruned directories of the search rule set, including the project state directory. One bounded native worker owner serves list and search. Deadlines return promptly, a permit is held until its worker exits, and acquisition is bounded by the call's deadline.

## ARCH-TOOLS-042: A Code Mode Worker is reused only when nothing of the earlier invocation can reach it

Code Mode runs invocations on a bounded pool of reusable Workers, one invocation per Worker at a time, with fair admission across sessions. A Worker is reused only after its program returned on its own or was suspended whole, and no answer to an earlier request can still arrive. A reset first drops every pending bridge call and measures a fresh heap baseline. Any other ending terminates the Worker. The end of a script aborts and joins its nested calls before its result settles. Workers share process memory and native resources, so a heap budget is a sampled watchdog.
Not: Treating a Code Mode Worker as a security sandbox or its heap budget as an enforced limit.

## ARCH-TOOLS-043: Git AI attribution is isolated runtime infrastructure

Git AI attribution is runtime infrastructure, not a selectable module, a durable fact family, a retry authority, or a tool-execution gate. Each project runtime owns one attribution service, which credits each changed file in the Git work tree that holds it. The service reports a file's text before and after a change through one bounded lane of owned commands. It starts Git AI's own background service through the persistent authority. No failure of the attribution service changes a tool's behavior. Each request captures the model and the conversation that its reports name, so a later configuration change cannot relabel them.
Because: Git AI's own shell events credit an agent with every file that anyone saves while a command runs, and an owned command ends the background service that Git AI starts from it.
Not: Modeling attribution as a tool-execution gate or a module, or sending Git AI's shell events.

## ARCH-TOOLS-089: A Git command waits for the reports of earlier changes

On the project's computer, a Git command that changes the repository starts only after the attribution reports of the agent's earlier changes were sent and Git AI's service runs, or after a short bound. Every other command starts without a wait.
Because: Git AI loses the credit of a change that it learns of after the commit, and of a commit that its service does not see.

## ARCH-TOOLS-044: A tool states its policy once, and the serving model selects its registration

A tool declares its action, category, persona grant, clone inheritance, and order once. A tool with a shell registration also declares the command and directory of each call. Each registration declares one presentation with its wire shape, provider-visible name, and a description for each wire form. For each exposed name, the serving model's admission selects exactly one registration, which dispatch uses and history and the request audit record. Settings, grants, allowlists, gate call data, hooks, prompt assembly, and history readers name a tool, never a registration, and resolve a recorded or provider-visible name to it through the registry.
Not: Rewriting one registration in place for each model.

## ARCH-TOOLS-056: Every caller resolves the interaction profile through serving-model policy

Interaction profile resolution is serving-model policy, shared by chat, workflow workers, subagents, retries, capped requests, failover, and direct headless tasks. A literal headless system prompt reaches the provider byte for byte, without profile guidance.

## ARCH-TOOLS-045: Tool contributions settle against the planned set

A tool factory answers the tool, an omission reason, named sub-omissions, or a refinement that settles the tool against the planned set. A registration declares its interaction contract, provider-visible name, allowlist identity, and capabilities. External script tools arrive through code-tools contributions. A native tool can offer a second registration to scripts under the same logical identity and gates. The planner names no module and the code module names no tool server.

## ARCH-TOOLS-046: One module owns the runtime-invocation tool

Exactly one installed module contributes the runtime-invocation tool: its provider-visible name, its execution facets, and the call input that each recorded invocation of any version stands for. Kernel tool-execution, tool-result, transcript, and child-reconciliation readers read that one installed owner and do not name the tool.

## ARCH-TOOLS-047: Persistent launch and stop follow each platform's contract

On macOS and Linux, a persistent process runs under the shared supervisor as a detached group leader. It keeps a retained control channel and has no guardian watch. Its stop is a request over that channel, never a signal from the host to its group. A stop that does not settle within its bound reports unsettled and can be retried. Only two launches manage themselves without a supervisor: Flywheel's own service, and a command that exits and leaves a process of its own program running. An unsupported platform refuses before spool creation or launch. ARCH-TOOLS-036 states the Windows contract.
Because: A process that must outlive Flywheel cannot be held by a handle that dies with Flywheel.

## ARCH-TOOLS-048: Special launch authorities stay bounded

The terminal-successor authority starts only the build that a terminal follows where the platform cannot replace a process image, sharing the shell's foreground job and terminal, and it is not a general launch surface. The Windows private-directory authority admits private roots through native security interfaces that refuse before private data is written, caches only the immutable account access list, and uses bounded system commands only for read-only verification.

## ARCH-TOOLS-049: A consent mutation without an Ask User surface is refused at its tool

A mutation that requires consent, in a request that has no Ask User surface, is refused at its tool boundary, and the refusal advertises no recovery tool that the request cannot use. Ask User decision variants derive from the final planned owner tools, so an allowlist never advertises a decision for an omitted operation.

## ARCH-TOOLS-050: A remote call without an answer has an unknown outcome

A remote call that ends without an answer has an unknown outcome. Its result says that the effect may have completed and must be checked before the call repeats, and a Code Mode result names each nested call that still runs. A script call that a planned replacement cuts also has an unknown outcome, unless it only reads or ends within the replacement's grace. It rejects in the script with text that says so.

## ARCH-TOOLS-051: Processor admission is measured, never declared

Independent of agent and workflow caps, one governor in the account service measures the processor demand of each owned command container on its computer, its ready threads, against a budget of the logical core count. While Flywheel's processor-heavy containers exceed that budget, it holds those that wait their turn (ARCH-TOOLS-092) by stopping their payload processes, never their supervisor. A held or blocked container has no ready threads and frees budget, so a hold never deadlocks running work. A container that a chat's own turn starts is never held and counts toward the budget.
Because: On a saturated machine every command slows and none finishes, and processor time then measures only each container's share of the machine, not its demand.
Not: Launch-time command slots or a cost that the agent declares, because a command's cost is unknown before it runs.

## ARCH-TOOLS-092: Held containers take turns, and no hold outlasts three seconds

The governor runs its processor-heavy containers from the front of one queue, in launch order at first, while their demand stays under the budget. At each one-second reading, every container that ran a full second goes behind those that wait. A container held for three seconds runs at the next reading, even past the budget.
Because: A held command's own clocks keep running, so a long hold makes its tests and network calls time out although nothing failed.
Not: Holding the newest containers until the oldest finish, because a hold then has no maximum.

## ARCH-TOOLS-052: One rule set bounds every agent file search

One rule set bounds every agent file search by processor time, a wall-clock backstop for read waits, and pruned directories. Pruned directories are artifact names and ignored directories, except one that the call names. The search and list tools apply the rules in process, counting processor time on every search thread. On macOS and Linux, the agent shell applies them through shims around the person's own search programs. A shim adds only exclusions and the limit, never translating one program into another or shaping its output. A shim whose walk cannot skip a directory removes pruned directories from its results.
Because: A wall-clock limit on a shell program also counts the pipe that it filters and the load that it shares, so it kills narrow searches and filters of long commands.
Not: Redirecting grep to rg, because the two programs read the same flags and patterns differently and the result is silently wrong.

## ARCH-TOOLS-057: A file read bounds its own window and records only what it returned

The read tool bounds each result itself, by a line limit and by the byte limit of one tool result, which the tool-output boundary owns and hands to the call. A window ends at a whole line, and the result names where the next read continues. The read ledger records only the whole lines that the result returned. A line longer than the budget is shown as a marked prefix and is not recorded. The tool-output boundary never cuts a read window, and a read names no recovery file, because the file is its own source.
Because: A cut after the read records coverage for lines the agent never saw, so the stale-read warning cannot fire for them.
Not: Cutting the head and tail of an oversized read at the tool-output boundary.

## ARCH-TOOLS-058: A short-form tool answers with its contract or runs

A call to a short-form tool with no arguments returns the tool's full contract and does nothing. Any other call coerces and validates its input against the full schema at the shared dispatch boundary. An invalid call returns its problems with the full contract and does nothing, and a valid call runs. No state records which contracts an agent has read.
Not: a first call that always returns the contract.

## ARCH-TOOLS-060: The runtime reminds an agent of each worktree it left

The command analyzer records each Git worktree that a session's commands create on the project's computer. When that session ends its turn or hands off while such a worktree still exists, the runtime names it once. It names the worktree once more when it becomes published: clean, with every commit on a remote branch. A worktree that contains the session's execution directory is named only once it is published, and that reminder directs the agent to move out first. The agent then removes it or records why it stays: in its handoff, or, for a chat, in its checkpoint.

## ARCH-TOOLS-062: The runtime reminds an agent of large scratch it left

When a session ends its turn or hands off, the runtime names once each top-level entry of the session's scratch folder that the turn wrote and that holds more than 100 MB. It measures only those entries and stops counting at the threshold. It never names an entry that the runtime itself manages. The agent then deletes each named entry or states why it stays.
Because: The scratch prompt alone did not stop sessions from leaving gigabytes behind, while the worktree reminder made agents act.

## ARCH-TOOLS-068: One terminal rendering serves every reader of command output

Every reader of a command's output applies one terminal rendering to the raw bytes: the settled result, the live tail, a background output read, a watch, and a stderr note. Line counts and offsets therefore agree across readers. Redrawn text is rendering, like a removed escape sequence, not dropped output. The retained output file keeps the raw bytes. File text keeps treating a bare carriage return as a line ending.

## ARCH-TOOLS-069: A synonym is declared where its meaning is known

A synonym whose meaning is the same in every schema that declares its target key belongs to the shared dispatch coercion, which also applies it to external tool schemas. A synonym whose meaning depends on one tool's units or semantics, such as a time unit, belongs to that tool's registration. No synonym renames a key that the schema declares.
Because: An external schema can give a shared key another unit.

## ARCH-TOOLS-070: A supervisor names the processes it ends at natural exit

A supervisor's natural-exit termination decision names each process that it ends by process ID and executable name, never by arguments. The launcher returns these names with the exit status, so the tool that ran the command reports them.

## ARCH-TOOLS-071: A web call keeps each operation that worked

A web call can hold several operations. Its result keeps each operation that worked and names each one that failed, with the reason. The call fails only when all of its operations failed. This rule is the same for every retrieval provider.
Because: One missing page otherwise discards the searches and pages that the same call already paid for.

## ARCH-TOOLS-072: A line ranker scores lines and the shell keeps the cut

A module can contribute one line ranker. The shell calls it once for a settled foreground command, only when its own generic rule would cut output that an agent reads. The ranker receives secret-masked text and returns one score for each line, or nothing. The shell chooses the lines within its own byte room, marks each omission, and hands over the full output (ARCH-TOOLS-040). Without scores, the shell's own rule applies.
Not: A module that rewrites a tool result.

## ARCH-TOOLS-073: One owner asks an agent about its running commands

One owner holds the bound on early waits, the facts, and the question that an agent reads about its running commands (PI-AGENT-174). An expired wait and the foreground limit both read it. The bound derives from the wait's opening, the command's start, and the holds that its executor saw (ARCH-TOOLS-051), so a restored wait needs no stored state. The owner works only when a wait opens or ends, and has no model and no authority to end a command.
Because: Only the agent knows what it still needs from a command, and a wait that already expires is the cheapest moment to ask.
Not: A judge model, a monitor process, a limit for each kind of command, or an expected duration that the agent declares.

## ARCH-TOOLS-084: Script tool search ranks by weighted words

The script catalog ranks tools with one field-weighted word index over tool names, namespaces, descriptions, and parameter names. A native tool that the query names comes first. The index belongs to the prepared catalog of one revision.

## ARCH-TOOLS-093: The tool host runs Flywheel's own tools

The tool host of a cloud machine runs the same tool definitions, command rules, and process ownership as the project's computer. One bundle for each release serves every target. The project's computer replaces a tool host of another build only before the machine's first call. Afterwards both sides speak the version that the tool host states (ARCH-RUNTIME-034).
Because: Replacing a tool host ends the commands that it runs.
Not: A second set of tools for cloud machines.

## ARCH-TOOLS-094: One connection carries every request once

The project's computer opens one authenticated connection to each cloud machine. Every request has one identity and one answer, and a request that is sent again joins the first run. A lost connection ends no call and no command. No command of an agent receives the connection's credential.
Not: Sending a call as a new one after a lost connection.

## ARCH-TOOLS-095: One registry owns the commands of a cloud machine

The tool host owns a command's process, output file, and deadline. The session registry on the project's computer holds one entry for it and alone owns its notices, waits, and client rows. The command continues through a lost connection, a replacement, and a crash of Flywheel, and the next runtime takes it over before the agent's next model request. The tool host keeps each end and watch event until its notice is held durably.
Not: A second process registry for cloud machines.

## ARCH-TOOLS-096: One owner lands the changes of a cloud machine

One owner on the project's computer lands the changes of each cloud machine in the agent's work tree. It merges them with the current files against the state that the agent last received. It publishes through the shared path (ARCH-TOOLS-012) in its order (ARCH-TOOLS-014), and merges again when a file changed meanwhile. Landings that wait for one directory share one reading of its files, and each keeps its own verdict. A landing runs before a handoff is accepted, before a child starts elsewhere, and at every other end or pause.

## ARCH-TOOLS-097: A landing never changes repository state

A landing captures and merges through a private Git directory that Flywheel owns. The project's index, HEAD, refs, stash, and objects never change. Only file content, links, and the executable mark come back. A file that the project ignores never does.

## ARCH-TOOLS-098: A landing conflict returns to the agent

A landing never writes conflict markers into the project. It sends the current files to the cloud machine, marks the conflict there, and refuses the handoff with the file names. The agent keeps its tools, also at its turn budget, resolves the conflict, and hands off again. Agents take bounded turns at conflicts in the same files, so each merges once with all finished work. A bounded number of new conflicts ends the attempt as work that did not land (ARCH-SESSIONS-059).

## ARCH-TOOLS-099: The runtime names repository work that would not come back

Before a handoff from a cloud machine is admitted, the runtime names once each worktree, branch, commit, and stash there whose content a landing leaves behind. The agent then brings the content into its execution directory or states in its handoff why not.

## ARCH-TOOLS-100: Flywheel's own files reach a cloud machine when a call names them

Before a cloud call, the runtime sends current named session and agent output files. A named skill file brings its installed folder, excluding environment files, within one size limit. Other reads outside the agent's directory stay on the project's computer. Tools there fetch named machine files and return their writes. For a shell command there, the execution environment stages named inputs in a private folder and returns only named new files when the command ends.
Because: A copied file is readable by every command of the machine, so credentials and private files must not travel.

## ARCH-TOOLS-101: A change on a cloud machine is recorded as on the project's computer

Each edit on a cloud machine passes the same admission, compare-and-swap, and readback there, and its result commits the same file-change record. The landing adds one record of its own, which names the files that it published and those that the project held already. Git attribution runs at the landing.
Because: Evidence about a test depends on whether a file changed before or after it ran.
Not: Recording every change at the landing, which would date each change after every test.

## ARCH-TOOLS-102: A cloud machine reports its memory before it can be lost

The tool host measures the memory of its whole machine and counts the processes that Linux ended for lack of memory. It sends a new report only when the highest use grew by a fixed step or the count rose, and always before the result of the command that ran meanwhile. The project's computer keeps the last report, so it outlives the machine, and writes one diagnostic record for each machine that its agent leaves.
Because: Memory that runs out can end the tool host itself, and then nothing on the machine can answer.
Not: Asking the machine for its memory after a failure.

## ARCH-TOOLS-103: Commands cannot take the memory that a cloud machine itself needs

The commands of a cloud machine share one memory limit, including those that run with administrator rights. The limit reserves space for the tool host, the starter, and the provider's programs. Linux can end command processes at the limit without ending those programs.
Because: A collection of small processes can exhaust the machine and end it.
Not: Changing which process Linux prefers to end, because the machine can still be lost.

## ARCH-TOOLS-105: The account service measures command memory

The account service measures each claimed shell container as a whole, counts each process once, and ends only a verified owner’s container. A memory stop keeps its cause through handover and history.
Because: A command can start many processes and replace any one that ends.
Not: A limit on the shell alone.
