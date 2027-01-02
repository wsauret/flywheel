# Runtime Architecture Intent

This file states how the runner host, process placement, the account service, and runtime configuration are organized.

## ARCH-RUNTIME-001: One runner host serves every agent invocation

Every agent invocation, including chat, workflow agents, subagents, direct headless tasks, benchmarks, learning reviews, and title generation, runs the same agent loop through one runner host. Each caller's differences enter through typed ports for input, tools, capabilities, persistence, observation, and result, so no caller creates a parallel loop, lifecycle, or runtime mode. A direct headless task composes that same host in the CLI process with shared bootstrap and ordered disposal. Only the chat composition supplies an ask-user port, so only a chat asks the person.

Because: Caller-specific ports express capability without parallel semantic runtimes.
Not: A runtime or mode registry that switches agent semantics per caller.

## ARCH-RUNTIME-002: The runner host consumes authorities and owns none of them

The runner host owns runner-context construction, one logical generation and its recovery, interruption, settlement, and the prepared model presentation of each serving attempt. The turn slot of the chat runner owns the turn lease of the chat, its reservation, and explicit resume. It does not own provider-request admission, workflow control, session lifecycle, durable conversation authority, benchmark policy, or capability admission: it consumes those owners through ports and mirrors none of their state.

## ARCH-RUNTIME-003: One recovery policy restarts unattended runs

One unattended recovery policy, the only restart owner, decides from its in-memory count of served requests whether a failed run of a workflow agent, subagent, or headless task runs again from its recorded conversation. A run that it starts again keeps the failed run's limits, so its model-call budget continues and a limit that ended a run stands until an explicit Resume. A run whose model cannot serve waits for that model (ARCH-RUNTIME-082); a headless task waits only while its process lives.
Not: A recovery policy that retries or fails over inside a request.

## ARCH-RUNTIME-082: An agent's model is fixed for its run

A run resolves its role once and keeps that model and effort until the person changes the setting. An unoffered saved model resolves to the newest admitted later version of its family and major line. A role with no saved model records its pick in the conversation, so a restart keeps it. A model that cannot serve arms one wait. Its deadline survives exits and replacements. The deadline, a person's message or Resume, or an admission change that lets the model serve ends the wait. A deliberate interruption withdraws it.
Not: Passing over a model that cannot serve to another role preference.

## ARCH-RUNTIME-083: The project's control composition owns store usage and idle reclaim

The project's control composition owns the store's usage as live state, which each maintenance job reports. Only idle reclaim looks for deleted chats and superseded rows, so no per-change path reads the history. It runs after the startup job, while executors report no work, hourly at most, except that a deletion makes a run due at once. It erases deleted chats, then superseded rows, then unnamed staged content, then moves inline prompt text to the shared store, then returns free pages. It writes through the state Worker in bounded steps and is withdrawn when work starts.
Because: Bounded steps keep a write's wait to one step.

## ARCH-RUNTIME-091: A full store rebuild runs only while the project is closed

A full rebuild of the primary store runs only in the Reclaim storage run, with the project closed, under the exclusive state generation. The service starts that run by itself, unannounced and at most once per open, for a store not in incremental mode with less than 8 GiB of live data. It does so after an idle reclaim run has finished, once executors report no work and no client has asked for an action for 10 minutes.
Because: The rebuilt file takes the store's name, which only a closed project allows.

## ARCH-RUNTIME-004: Headless chat is a frontend over the production runtime

Headless chat is an Agent Client Protocol version 1 frontend over the production project runtime, not a second chat composition. Its requests reach the ordinary client mutation and query boundaries, and its output derives from the same session and conversation projections. The runtime owns profile admission, failover, questions, child supervision, durable history, and the decision that the agent is done, which it takes from the chat's own launch tree and serves as a query. The frontend owns only framing, correlation, and input-stream lifetime, and never answers a question on the person's behalf.

## ARCH-RUNTIME-084: An attended headless chat runs in the account service

An attended headless chat reaches the runtime through the resident account service, as every other interactive client does. An unattended run, or an attended run with process-scoped options, hosts the runtime in its own process under the project's exclusive headless claim.

## ARCH-RUNTIME-005: One account service is the sole public serving placement

One resident account service per account and lane is the sole public protocol and control placement, and each project has at most one open composition inside it, so every surface reaches the same live sessions. The account service renders nothing: the terminal, editor windows, browsers, and paired devices are all its clients. Each project composition keeps its own event store, projections, and writable fact lane, and account routing and process initiation never become project facts.

Because: One shared live session across every surface needs one runtime per project.
Not: A runtime inside the terminal process, which gives a project one runtime per open surface.

## ARCH-RUNTIME-006: Interactive production runs in three placements

Each open project runs in three placements. The account process owns the public protocol, control, the public UI sequence, passive history reads, and startup maintenance. One state Worker owns the primary store, session lifecycle, ordered writes, generation fencing, and recovery. One executor process owns the runner host, providers, tool dispatch, transcripts, model resolution, and conversation search. Placement and transport change without creating another logical runtime. A focused test may host a composition in-process, substituting only placement or transport. Production has no backend selector, and tests get no alternative runtime semantics. An in-process test proves neither process isolation nor socket lifetime.
Because: Provider and store bursts must not starve public control and rendering, and a turn must outlive the client that started it.
Not: Running the runtime on the terminal's render event loop.

## ARCH-RUNTIME-007: A project's composition moves as a whole

A project's control composition, state Worker, primary store, executor generations, and working tree are always on one computer. A project runs on another computer only when that computer's runtime opens the whole composition. A cloud machine holds no part of the composition, only a copy of one agent's execution directory and the tools that work on it (ARCH-RUNTIME-098).

Because: Write acknowledgement is one round trip per item, recovery reads the working tree and the process table, and process exit is observable only on the same computer.
Not: Running the executor on a different computer from its state Worker and primary store.

## ARCH-RUNTIME-008: Installed and dev lanes own separate account resources

The executable selects its lane at startup: installed for a compiled build, dev for a checkout. A client starts and contacts only its own service. Each lane owns its discovery, attach credential, identity, start lock, hub port, relay identity, remote pairings, cloud images and service registration under the account root. Only recovery of an unfinished cloud run can use the other lane's cloud resources (ARCH-RUNTIME-102). Device records and push subscriptions remain machine-wide.

## ARCH-RUNTIME-081: A dev-lane service is resident only under its registered job

A dev-lane service stays up while nothing holds it only when its own lane's registered job started it. Any other dev-lane service retires soon after nothing holds it, also in the login home with no registration. The dev lane's registered job runs the service from the checkout's current source each time it starts.
Because: A dev service that a client started runs one fixed snapshot, so it must not outlive the work that asked for it.

## ARCH-RUNTIME-009: A project is open in one process of one lane

A project is open in at most one process of a lane and in at most one lane at a time. Same-lane replacement is exclusive: the outgoing service skips recovery only by releasing its sole serving holder atomically after a durable flush, and otherwise the successor runs full recovery. Discovery records are discovery only; each open project's state generation lease is the sole guard over durable state.

## ARCH-RUNTIME-094: A holder on another system counts until it is known to be gone

A holder record names the system that wrote it, and a record of another system counts as a live holder. Nobody opens, moves, joins, rebuilds, or reads a store with such a holder. Whoever only reads a store is a holder while they read; only other systems count the reader of closed projects (ARCH-RUNTIME-092). Its own system removes a holder's record on close. Where two systems share one kernel, as two containers do, the kernel says whether the holder runs. For any other killed holder, the person's answer removes the records that they were asked about, never a later one.

Because: Neither a lock of the store nor a question to the kernel crosses the border of a virtual machine, and two systems that write one store destroy it.
Not: Reading a record of another boot as one that an earlier start of this system left.

## ARCH-RUNTIME-010: The account placement does no heavy work on its event loop

The account placement constructs and invokes no runners, providers, tools, or primary store connection. Its heavy account-wide work, such as update file work and startup maintenance, runs on owned Workers off the account event loop, and no project executor composes either. Imports on the account path perform no eager expensive initialization.

## ARCH-RUNTIME-011: Auxiliary Workers are bounded owned resources, not runtimes

Auxiliary Workers are owned resources inside one process lifetime. Examples are history, maintenance, update installation, edit copies, model documents, Code Mode, state reads, fold cache writes, the profile Usage authority, log writes, file publication, and hard-exit timing. They are never agent runtimes or detached services, and none shares the primary write connection. One reviewed Worker construction authority and one registry of per-role generation budgets bound every role, so no restart path can create unbounded native handles. Filesystem and interpreter work run on these Workers so they never block the executor event loop.
Because: Each Worker retains a native resource for its lifetime on some platforms, so construction is a safety contract, not only retry policy.

## ARCH-RUNTIME-087: The owner of an operation prepares for the next action

Each foreground operation waits only for what its result requires. The owner of a likely next operation prepares reusable work in the background. A request takes priority over unrelated preparation and joins matching work in progress or reuses a result that is still current. The owner bounds contention, stops obsolete preparation, and lets a request proceed if preparation fails. Preparation grants no permission to act, spend, or skip a required check.
Not: Deferring all work until first use, or starting every possible operation in advance.

## ARCH-RUNTIME-012: Startup protects two foreground milestones

Startup has two foreground milestones, the first interactive frame and chat runner readiness, and work that neither requires stays off their path. Views load on demand, and noncritical initialization, preloading, warming, reference publication, and maintenance run only through owned deferred or background execution with contained failures.

## ARCH-RUNTIME-013: Warming uses the admission owner that serves real sessions

After the first terminal frame, the runtime prepares the chat runner, Bash parser, and background history service. Callers in one runtime share that work, reuse success, and can retry after failure. The first send reuses the effective auth profile prepared by ordinary session admission. A provider engine pre-start uses ordinary request preparation and hands the result to the provider. It builds no turn, settles no usage, records nothing durable, and claims no recheck or routing state. Shutdown joins admitted warming and reference publication before it releases runtime projections.
Not: A warming-only profile selector or dependency cache.

## ARCH-RUNTIME-088: The account service prepares the first project without opening it

While the account service starts, one standby state Worker loads its code without opening a store. The first project takes that Worker if available. Once the service owns its address, it starts the process guardian without waiting for a launch. The first launch joins that start or starts a guardian if preparation failed. Neither preparation admits a project before service startup is confirmed.

## ARCH-RUNTIME-089: Project startup overlaps loading with admission

While the state Worker opens a project, its first executor loads its code. The executor cannot act for the project until the state Worker admits its generation. A failed open releases both.

## ARCH-RUNTIME-014: Startup status precedes the protocol and comes from one step catalog

Startup status reaches clients before the protocol serves. The account service reports process startup, and any death before it can serve, on its handshake output. Each accepted socket answers account attach with phases, failure, or ready before protocol framing begins. Every phase is one step of an ordered startup catalog in the published protocol. Producers name only a step, and only the account service turns it into words, so a skipped step keeps its place. Concurrent callers join one start. Startup status never enters the event lane.
Because: The blocking window is exactly the time before the protocol server exists, so the event lane cannot carry it.

## ARCH-RUNTIME-015: Nothing converts durable state before a start is confirmed

An account service admits project opens, starts account module services, and starts the update coordinator only after its start is confirmed after the listen. Until then it listens and answers, writes only bookkeeping that every build reads, and an open that waits claims no project, so it neither counts as opening nor blocks a replacement. A malformed account configuration starts on defaults and never counts as a failed start.

Because: The rollback of a start returns only from a build whose service never listened, so that rollback never meets durable state the failed build converted.
Not: A migration mark that refuses the rollback after a conversion.

## ARCH-RUNTIME-016: Passive reads never start an executor; transcripts come only from the executor

Passive catalog, detail, workflow-view, change-summary, and module reads for sessions with no published execution activity are served by the account's history Worker and never acquire an executor generation. The same Worker reads the listed chats of a closed project from its store, which opens no project. Only the executor builds a transcript, and an open tab's transcript is its runner's, so a transcript read starts or waits for an executor and the transcript is built once. Any executor-published activity keeps all of that session's reads on the executor.

Because: Browsing history must not wake execution, and live tail and settlement state stay intact only where they are produced.

## ARCH-RUNTIME-092: A read of a closed project's store claims nothing on its own system

A read of a closed project's store is read-only and short, holds no state lease, and tries again when an open or a close is in progress. Only another system counts the reader, for as long as it reads (ARCH-RUNTIME-094). The account service checks each closed store at a fixed interval for changes by another process, even between readers, and folds only those changes. A check of a store whose files did not change opens and writes nothing.
Because: A reader that holds the lease makes an open beside it skip its maintenance.
Not: A file watch, which misses the commits of a process that keeps its store open.

## ARCH-RUNTIME-017: Executor readiness never resolves a serving profile

Executor readiness never resolves or prepares a serving profile. The account retains the resolved chat default as pending, none, or an exact model and effort across executor generations. It seeds each generation with that default and publishes a latest-collapsible view. Tier vocabulary never crosses the client boundary. A send or resume by the person or an authorized trigger admits work through ordinary profile and provider checks, never through executor readiness.

## ARCH-RUNTIME-112: The account wakes projects for due work

The account wake owner retains deadline hints by lane, project and source. A hint grants no permission. The executor reconciles due work against project facts and current admission before dispatch. A waiting trigger holds no project open and delays no replacement.

## ARCH-RUNTIME-018: Generation acquisition is the one owner of executor restarts

Generation acquisition owns executor restarts and gives work only to ready generations. Input, an open tab, a transcript read, a due trigger or owed recovery can request execution after a generation ends. Repeated early deaths back off without refusing input. Only failed recovery refuses input in the person's terms.

## ARCH-RUNTIME-019: Account-executor channels behave like pipes, never fuses

The account and an executor generation communicate over authenticated private channels for state, output, lifecycle, and control. A full queue makes the sender wait instead of rejecting or closing, a message that cannot be framed fails alone, and lost output becomes one gap that the account repairs from the store. A lost socket detaches its channel rather than closing it, and requests in flight on it fail as unknown outcomes, never replayed.

Not: Closing a channel or ending a generation on backpressure, a lost socket, or an oversized message.

## ARCH-RUNTIME-020: Process exit is the only death signal

Process exit, observed through owned-process supervision, is the only death signal of a process on the project's computer, and only the provider states that a cloud machine ended (ARCH-RUNTIME-099). A socket close never implies death. Executor responsiveness is judged by account-side heartbeat periods in which a host sleep or an account stall adds no silence, and a wedge proof ends a generation only while something waits for it to answer. A start has no deadline while heartbeats continue, and the account records the cause of every generation end.

## ARCH-RUNTIME-021: Tool commands run at lower priority inside a normal service class

Tool commands and their supervisors run at a lower OS scheduling priority established before their payload starts. The account process, the state Worker, and the executor are not lowered. Every service registration runs the service tree at the normal interactive class, with no manager stop for elapsed time or battery state and no stop timeout shorter than the service's own drain.

Not: A background-class service registration, which throttles every descendant with no way out.

## ARCH-RUNTIME-095: Loops and their collector threads run ahead of tool commands

Each event loop that an interrupt or a turn waits on is scheduled ahead of tool commands. In the account process and the executor, the garbage collector threads that can stop such a loop, and the thread that keeps them there, are scheduled with it, and no other thread is raised. On Windows, the account process, the executor, and the terminal client run one priority class above normal, which no command inherits.
Because: A loop that is scheduled ahead of tool commands still waits behind them while a collector thread that stops it is scheduled with them.
Not: Raising only the loops, because a loop then waits for seconds behind tool commands for a collector thread.

## ARCH-RUNTIME-022: Durable and diagnostic event delivery are separate lanes

Runtime event subscriptions select their event types before queue admission, and each type group keeps cross-type order through one queue. Durable fact mapping and disposable diagnostics use separate subscriptions, so streaming deltas and diagnostics never queue behind a database write. A full reliable lane pauses its source as cooperative flow control, cancellation never cancels accepted facts or skips usage settlement, and durability barriers stay separate from flow control.

## ARCH-RUNTIME-023: Client holds decide a session runner's lifetime

Each client connection holds the sessions it shows, and the account service orders each session's activations and releases on one lane, so the executor learns once when the last hold ends. The executor then ends the runner only when its turn is at rest and no subagent, workflow or background command of the session runs, and a new activation cancels that end. A release alone never closes, renames, removes, or changes the lifecycle of a session. When a chat's tab closes, the executor closes the chat at that same rest, unless a new activation cancels that close.
Not: Ending a runner when its surface closes while a turn is in flight.

## ARCH-RUNTIME-024: Project holds decide whether a stop is a restart or a close

The account's surface registrations, including holds the service takes on a surface's behalf, decide whether a project is held, and the account sends that answer with each executor stop. A stop while the project is held is a runtime restart and keeps every session; a stop with no hold is the close of every tab. An executor that cannot know the clients, as after its service vanished or during a failed startup, keeps everything, and an unreadable conversation record counts as content.

## ARCH-RUNTIME-025: Project open and close affect only that project

A project open acquires all or nothing. A failure closes every partial bridge and channel before the failure is published or a retry is permitted. Closing a project withdraws its maintenance, settles or recovers its executor, and releases its state. It leaves the account's shared resources and sibling projects intact. A close that cannot settle leaves the project failed, and the next attempt retries only the unsettled owners. Idle reaping closes a project only after its local, browser, and relay holds are gone and it reports no live work. Reaping never stops the account service or a sibling project.

## ARCH-RUNTIME-026: Every open project owns its browser endpoint off the critical path

Every open project owns its loopback browser endpoint, whatever surface opened it. Endpoint startup begins after foreground readiness and never gates terminal admission, project shutdown joins that startup, and a failed start leaves the project serving its other clients and permits a fresh attempt.

## ARCH-RUNTIME-027: Shutdown bounds nest so the inner bound ends first

Shutdown bounds form one nested chain: an executor's own hard-exit bound lies inside the account's stop of that executor, which lies inside the account's drain bound, which lies inside the service manager's stop timeout. An executor that never reported ready has served nothing and is ended at once, outside the chain.

## ARCH-RUNTIME-028: Account shutdown withdraws from discovery before it drains

Account shutdown first withdraws from discovery, stopping its listener and removing its identity record, so a successor can claim the address while it drains. Nothing removes the address after that, and a start removes a stale address only when its probe proves that nobody listens. The drain settles each project under the drain bound and reports an unsettled project only after every sibling settles. A successor waits for a still-closing project to release its claim and refuses the open if that wait reaches the drain bound.

## ARCH-RUNTIME-029: Disposal is ordered and awaited

Disposal runs in order and every step is awaited: session-type cleanup, then flushing of budget, conversation, and event writers, then file handles, scopes, roots, and logs. Writer lanes, save points, and logs are data-loss boundaries. Client reactive cleanup belongs to the client's ownership roots, while processes, streams, file handles, and scopes need explicit disposal.

Not: Fire-and-forget disposal.

## ARCH-RUNTIME-030: Floating aborts are contained; other uncaught failures end the process

A floating abort on the account, executor, background, or maintenance thread is contained with one coalesced warning, because an abort proves that its owner withdrew the work. Every other uncaught failure there ends its process or Worker with one redacted record and no ordered shutdown, because its state is not trustworthy. An executor first flushes its durable writers briefly.

## ARCH-RUNTIME-031: One replacement owner decides when a service makes way

The account service makes way through one replacement owner for a newer build, a changed registration or dev-lane source, a return to the lane's last proved build, or a person's restart. A build supersedes a service only when the installed current build differs from its executing build, read from its own executable at start. A client's cutover request is a hint that the service checks. No running process replaces its own executable. A replacement waits, with no deadline, only for unreturned admitted calls and projects still opening or recovering. An executor proven wedged meanwhile is ended as after a crash.
Not: Retiring a service on protocol difference or when its connection count reaches zero.

## ARCH-RUNTIME-032: A project left open continues at its next open

A service marks each claimed project for crash recovery and records the absolute deadline for a session surface to return. Only a settled close can leave a marker for the return alone. After listening, the next service in that lane opens unreleased projects with outstanding markers off the attach path, once the earlier service lets go. It skips expired returns without skipping work. Demand joins the same open. Whichever service opens the project first continues its work, at most once per cut, through ordinary resume.

## ARCH-RUNTIME-109: A release prevents automatic opens in that lane

The account service waits for active work to finish, then records the release durably before closing the project, regardless of client holds. It confirms release only after it gives up ownership. The service retains a Stop tracking request across disconnects and restarts and removes its lane's listing only after release. For an asleep project, it records the release without opening the project. Neither a reconnect, a saved work wake, an account task nor a service restart can reclaim the project. Only a successful open that a person requests in that lane clears the release.

## ARCH-RUNTIME-033: Running commands cross a replacement and are never rerun

A planned replacement never waits for, ends, or reruns a running shell command, including a child session's. It stops each script, then moves held foreground commands to the background. Each host saves its scripts as it closes (ARCH-TOOLS-090). It hands each command on the project's computer, through its supervisor, to the successor's owner, which adopts it before it resumes any session. The command's output is a log file. Its supervisor owns its exit status and deadline and keeps its build declared live until the end. An adopter first proves the supervisor alive, so a reused process id is never adopted.
Because: Waiting would keep every project and client of the account on the previous build for as long as one command runs.
Not: Waiting for running commands before a replacement.

## ARCH-RUNTIME-034: Cross-build handover state carries versions

Every record and channel word that two builds read across a replacement carries a version from its first release. A supervisor or a tool host answers a word of a version it does not speak by naming the versions it does. A reader that meets an unknown version reports it, leaves it unchanged, and offers no control that nothing could answer.
Because: Two builds read the same in-flight state across a replacement.

## ARCH-RUNTIME-035: A Windows executor container releases its members' children

A project executor's Windows container is the one container whose members' children leave it silently, and only from the moment the executor runs in it, so the executor is owned from its first instruction. Every process that leaves keeps an owner of its own and only a command's own container decides its end, so the executor's exit ends no command that a planned replacement handed over.

## ARCH-RUNTIME-036: A terminal follows the build that serves

An attached terminal follows the serving account service's announced build identity and never infers it from the installed current build while another build serves. When the serving build is current but speaks a protocol the terminal cannot, the terminal re-executes into that build after it checks the build's metadata, and a client that cannot re-execute reports it.

## ARCH-RUNTIME-037: The registered job is the only starter where it is registered

A client finds the account service or starts it. Where a service-manager registration in the login home is loaded and enabled, that job is the only starter. The client asks the manager to start it. A client launches the service itself only where nothing is registered and enabled. That launch is authorized persistent work from its lane's entry: the installed build, or the checkout's source. A registration file counts for nothing where no manager runs. A manager that does not answer stops the client only where the registration was enabled. A client that has begun to exit starts no service.
Not: A client-launched service beside a registered job, which holds the address while the job parks or respawns against it.

## ARCH-RUNTIME-085: A Windows client starts the service outside every job and proves it before the service runs

On Windows, a client starts the account service suspended, with a request to break away from every job, and checks that the suspended process is in no job before it lets it run. When Windows refuses the breakaway, or the process is still in a job, the client ends the suspended process and starts the service through WMI instead. The service's output goes to its spool files in both paths.
Because: The service must outlive an editor's kill-on-close job, a client sees only its innermost job, and a WMI start costs hundreds of milliseconds.
Not: A WMI start on every launch, or trust in a breakaway that Windows reports as done while an editor's outer job still holds the process.

## ARCH-RUNTIME-038: Only a proven login home registers or changes a registration

Process initiation registers the service with the platform service manager only when the account home is the login home and the machine runs that manager. Anywhere else, installation succeeds, registers nothing, and reports initiation unavailable. On Linux, only a missing systemd runtime directory proves that no manager runs. A registration is written only after the manager answers. A running service writes, reloads, or re-registers its own registration only when its manager started it and the login home is proven, and an unanswered proof is never remembered.

Because: A registration made from another home would run against the login home under the label and hub address of its service, and a file that no manager reads would stop the client's start.

## ARCH-RUNTIME-039: Registration changes never cut running work

Only an installation a person asked for creates a missing registration. An update refreshes an existing registration and never creates one, and a healthy running service is left undisturbed. A changed registration applies without cutting running work. No process inside the service's own tree stops or unloads its own job. A stop that a step needs runs as a transient service-manager job outside the tree. Uninstall and turning Process initiation off share one path.

## ARCH-RUNTIME-040: Only a proven-gone holder is reclaimed

A start lock, holder record, or owner record is reclaimed or swept only when its holder is proven gone. A holder the kernel does not answer for, or a record that cannot be read, still holds. Residency and manager-start decisions rest on what the kernel and service manager state, never on a probe that can fail open.

## ARCH-RUNTIME-041: One exit-code contract drives every service manager

One exit-code contract tells every service manager whether to start the service again. A start that must not run again exits as success. A retirement for a successor, or a refusal that can clear, exits with a dedicated restart code. Any other failure exits as an error. Flywheel ends its own process tree on stop, so no registration lets the manager kill the tree or stop the whole service for one process's out-of-memory end.
Not: A control-group kill on stop, which ends persistent work and kills executors in the middle of their drain.

## ARCH-RUNTIME-042: Only a build's own start failures park its service

Each installed account service start counts toward its build's rollback before command composition loads. A start that ends for a cause outside its build takes its count back. A failure after listening never counts toward rollback. A start that fails before listening or within its first serving minute joins the lane's failing streak. A sustained streak parks the lane's job until a start serves. A self-clearing refusal never parks, nor does a build that the release rollback can still replace. A parked service starts once per client start request. Repeats of one park condition coalesce into one count.

## ARCH-RUNTIME-043: Update work has one account owner, off startup and render

The account service composes one update coordinator, which runs with or without an open project. No project executor, client component, or detached daemon owns update work. Checks begin only after a startup deferral. Byte-heavy file work runs on an owned Worker, started only for an admitted install or a collection with something to remove. An install's commands launch in a guardian generation of the account service that the job opens and closes. Disposal awaits the timer's cancellation, the job in flight, its processes, and removal of uncommitted staging. The manual update command composes the same coordinator for one run.
Because: An executor's exit would cut an install, and an account with no open project would never update.
Not: Update work in each project runtime.

## ARCH-RUNTIME-044: The account service runs startup maintenance one job at a time

Each open project admits one startup maintenance job after its foreground readiness, and the account service runs the jobs, with its idle reclaim and Reclaim storage jobs, one at a time in one-shot Workers. A startup or idle reclaim job reads the store read-only and writes only through its project's state Worker. It runs deterministic maintenance before optional cleanup, contains cleanup failure, and is withdrawn and joined when its project closes. The Reclaim storage job owns the closed store alone under the exclusive state generation (ARCH-RUNTIME-091).

Because: Maintenance contends for the store's write lock, so readiness comes first and jobs never overlap.

## ARCH-RUNTIME-045: The account service owns the login-shell PATH

The account service learns the interactive login shell's PATH once, falling back to the login shell, after it listens and off the attach path, through the owned command authority at background priority within a bound. It reads only PATH from the probe. Each executor generation receives that PATH on its lifecycle channel and never probes itself. A failure is not kept: a generation that opens while PATH is unknown asks the account to probe again. A found PATH stays for the service's life. The key resolver separately asks the login shell for the one variable that an API key names.

Because: A service manager gives only a minimal PATH, and tools add their directories in interactive startup files, so only the interactive login shell's PATH resolves the same binaries on every lane.

## ARCH-RUNTIME-046: Shell load is admitted by processor use, not by container count

No project runtime bounds how many shell containers run. Each project executor registers every shell container it launches or adopts on its own computer with the account's processor admission (ARCH-TOOLS-051). Registration lasts until the owned exit observes an empty container or the executor hands the command to the next build. The account releases every container of a closed executor generation. Stop, Detach, and owner shutdown never wait for admission. Admission changes no ownership, persistence, or containment.
Not: A per-project count of shell containers, which bounds no processor use and queues cheap commands behind idle services.

## ARCH-RUNTIME-047: Engine child-completion notices never reach the parent

When children of one chat tree share an engine process (ARCH-PROVIDERS-006), the engine's own child-completion notices never reach the parent or the engine's dispatcher; completion reaches the parent only through Flywheel's completion reconciliation.

Because: Each child notice reaches a running parent as new input, so a parent cannot share a process whose own notices start turns.

## ARCH-RUNTIME-048: Module process services are built in dependency order

A module can declare a process-scoped service that one owner constructs in dependency order when activation reaches it (ARCH-STRUCTURE-027). A module reaches another module's service only through that module's exported handle after declaring the dependency. Optional monitoring starts after kernel authorities exist, not during construction. At shutdown the owner closes admission and disposes every instance once in reverse dependency order before the event store writer closes, and one disposal failure does not stop the others.

## ARCH-RUNTIME-049: Portable services serve every composition that builds runners

A service whose factory reads only the portable kernel declares itself portable, and every composition that builds runners, interactive or headless, constructs it through the same activation walk. A headless run awaits each portable service's startup settlement before its first request; the interactive runtime never waits on a settlement.

Because: Headless runs, their workflow agents, and their subagents must reach the same module services as interactive sessions.

## ARCH-RUNTIME-090: The MCP service prepares enabled connections

The MCP service starts connecting to enabled servers before the first tool call. The interactive client does not wait for those attempts. When connector discovery is enabled, it runs alongside configured connections and only its current result applies. A replacement registry prepares its connections before the old registry retires and becomes visible only after that retirement.

## ARCH-RUNTIME-050: Service placement comes from the one catalog

One installed catalog declares each module service's operational host as account, control, or execution. Each host gives a service only the ports of that host, and a disabled factory is never called.

Not: A separate module registry for each host placement.

## ARCH-RUNTIME-051: Account services reconcile on declared inputs

An account-lifetime service declares the configuration inputs its constructor reads. Reconciliation keeps each selected instance, with its live project resources, while those inputs stay unchanged, and a selection or input change disposes only the affected instances before constructing replacements. A service that cannot start is contained to its module. The account service keeps serving without it and records the cause once. In every open project, it hands the cause to that module, which states it where the module's state already shows. The failed service retries when its inputs or selection change.

## ARCH-RUNTIME-052: One notification service per serving host

The account service owns the one notification service, with the journal of each interactive project and the journal of each auth profile. An executor forwards the notify seam to it, and a standalone execution host owns the same service and keeps both scopes in its local store. Shutdown stops producers first, then settles the notification sink and publisher before the store writer closes, and a notification durability failure blocks a successful shutdown result.

Not: A second notification service inside each executor.

## ARCH-RUNTIME-053: The Remote module contributes one account-lifetime relay service

While enabled and paired, the Remote module contributes one account-lifetime relay service. It announces only projects listed in its lane and the machine placement, and serves admitted device channels without another coordinator. It routes remote wake, creation and release through the canonical account project lifecycle. A sealed request names only a placement that machine offers, an Add project entry that it offered to that device, or a one-use offer from its other lane. A relay service that cannot start leaves the local surfaces served. Turning the module off closes its channels and releases only its project holds.

## ARCH-RUNTIME-111: The account service owns Add project

The account service discovers projects only from the central registry. It offers neighboring Git folders without entries as new. Discovery runs on demand off the account loop, writes nothing and never checks folders for older stores. Migration belongs to ordinary project open. Only the local account socket accepts typed paths. Offers expire, bind to one caller and identify a project or folder that the service checks again before a deliberate open.

## ARCH-RUNTIME-110: A transfer between lanes requires a sealed offer

The source offers only a listed, released project missing from the destination list. The short-lived offer binds the release, both runtime identities on this computer, and both current pairings of the same device. The destination checks the pairings and lists, consumes the offer atomically against that release and admits a deliberate open. Only success lists the project there. The source stays released. Neither service accepts a project path or shares a private key.

## ARCH-RUNTIME-054: Modules register transports without the kernel naming them

A module registers a transport listener before serving starts or after a live enable, and releasing the registration closes its serving on disable. The kernel builds one fresh protocol serving over each socket layer, shares the handler set, and counts every attached client for the idle reaper without naming a module.

## ARCH-RUNTIME-055: Reviews and observers are composition generations

Chat reviews and observers are owned generations of the selected composition, and each optional factory or callback failure is contained independently. Retiring a generation stops new delivery, joins admitted hooks and reviews, and disposes its resources, and a module observer releases the old runtime instance before it observes the new one.

## ARCH-RUNTIME-056: One config projection owns ordinary configuration reads

One runtime config projection is the resident authority for ordinary configuration reads, and it decodes canonical config bytes through one pure decode boundary that changes no file, store, resource, or subscriber. Conversion of a retired config shape happens before that decode under the config ownership lock, preserves the old intent, and publishes in one atomic, byte-idempotent rewrite. Ambiguous or malformed bytes are refused without changing one byte. A retired value that cannot be rewritten reads as its current value, with one warning; any other failed conversion publishes nothing. Runtime code keeps no second decoder, config cache, or startup-threaded config copy.

Because: Each feature that decodes its own copy invents its own freshness, malformed-input, and publication semantics.
Not: A config decoder or cache per feature.

## ARCH-RUNTIME-057: Config publications are immutable revisions with a closed status set

The config projection publishes immutable snapshots with monotonic revisions, a source identity, warnings, diagnostics, and one status from a closed set: missing, valid, malformed, or disposed. A malformed publication carries the fallback that PI-INTERACTION-076 requires and records which fallback is in force. An invalid module selection alone retains the last valid selection for its own fields only, and every other valid setting applies. A reread equal to the current publication does not republish, and disposal retains the final value and refuses later mutation.

## ARCH-RUNTIME-058: One general watcher, and every change notice is a reread hint

The config owner holds the only general watch of the canonical config file, and a filesystem notification is an invalidation hint that causes a fresh reread, never content or ordering authority. A one-shot command constructs the same owner with watching off and disposes it, and the account service keeps one watch whose hints refresh its own watcher-free owner and the update policy. The same hints tell a module's account service of each write of its own file directly in the account's data root. No domain keeps its own watch or a refresh callback that decodes its own copy.

Because: Filesystem events can coalesce, reorder, or name an intermediate write.
Not: Using filesystem event payloads as configuration, or one watcher per feature.

## ARCH-RUNTIME-059: The owner queue comes before the cross-process config lock

Refresh, publication, mutation, subscriber settlement, and disposal are serialized in the config owner's process-local queue. Work enters that queue first and then acquires the cross-process config ownership lock, and no code waits for the owner queue while it holds the lock.

Because: The reverse order lets two processes deadlock.

## ARCH-RUNTIME-060: Config mutations compare and swap against fresh bytes

Every config mutation states the value it expects, or that the setting is not authored, and applies only when a fresh reread under the ownership lock matches. A stale expectation, a decode failure, or a failed write publishes nothing. A committed write publishes exactly one revision from the committed bytes. A later durability warning rides on that publication without rolling it back.
Because: A client value can diverge from a stale or failed cross-process mutation.
Not: Optimistic client state for configuration.

## ARCH-RUNTIME-061: Each auth profile solely owns its configuration overlay

Role settings, attribution policy, training-route permission, and the provider settings each provider module declares live only in one auth profile's overlay; there is no account-wide layer and no fallback between profiles. Environment overrides apply only to the effective profile of the process and never write config.

Not: An account-wide role or provider-setting layer that profiles fall back to.

## ARCH-RUNTIME-086: Each setting declares one scope

Every setting declares exactly one scope: the account, one project, or one auth profile, and every client reads the scope from that one declaration. A project setting lives in the account data root, in one file of the project's entry once the account chose the entries, never in the project root, where a repository could bring it. No account-wide layer sits under a project setting, and no project falls back to another project's value.

Not: An account-wide default that each project overrides, which lets a change made for one project act on every other project.

## ARCH-RUNTIME-062: Every setting declares one application mode

The setting catalog assigns every authored setting exactly one application mode: live, next request, replace resource, use-time revalidation, or next use. A mutation is acknowledged only after live and replace-resource subscribers settle, and a replaced resource is disposed only after its replacement is published. A subscriber owns its own domain effect and resource lifecycle, never config authority: its failure returns committed-but-degraded and never rewrites config or rolls back a revision.

## ARCH-RUNTIME-063: One provider request captures one config revision

Each provider request captures one immutable config revision, holding the effective profile and frozen next-request policy, before prompt, tool, provider, and resource planning. All attempts and failover inside that request use the capture, and a later request can capture a newer revision. A config publication never cancels work in flight.

Not: Capturing config once per logical user turn.

## ARCH-RUNTIME-064: Modules own their configuration sections

A module owns one retained section of the configuration file, declaring its schema and default, its diagnostic owner, its application mode, whether it carries secrets, and the issues it explains in its own words. The kernel schema, loader, setting definitions, and configuration reference compose every installed module's section and name none. The loader decodes a section whether or not its module is on, so a disabled module's bytes keep their meaning.

## ARCH-RUNTIME-065: Module settings travel generically

A module can declare UI-safe settings, and the generic config projection and mutation carry, validate, and write them with an expected-value check. Only the declaring module interprets a setting's meaning; the kernel honours the module's resulting refusal and judges nothing itself. Secret sections never enter the projection, and the Settings surface derives provider status only from the secret-free auth projection.

## ARCH-RUNTIME-066: Safety decisions read the file, not the resident snapshot

Module admission and final update activation never treat the resident config snapshot as permission; each validates canonical bytes read under the config ownership lock and completes its decision before releasing it. Admission mints an immutable grant for the operation's required modules from that observation, uses the retained valid selection when the bytes are invalid, and enables every module when no valid selection was ever observed. The watcher refreshes the display projection but never admits work.

Because: A publication and a protected operation can race, and invalid input is not an opt-out.
Not: Authorizing a safety decision from the resident snapshot or the client snapshot.

## ARCH-RUNTIME-067: Admission takes no lock for an unchanged file

Because every writer publishes a new file by rename, admission reuses the selection its last locked reread decoded while the published file identity is unchanged, and takes no lock. A refused read and a missing file are never reused. A confirmed watch bounds how long another process's change can take to reach admission, and without a confirmed watch admission examines the file identity at each use; final update activation always rereads.

Because: Taking the lock writes and syncs to disk on the calling thread, and admission runs on hot paths.

## ARCH-RUNTIME-068: A module disable is an admission decision, not an interruption

Every seam reads the live module selection, which changes only after validated policy adopts a config change. Turning a module off removes its contributions, settings, commands, and observers at once. Its protocol runtime answers empty and refuses mutations. Admitted work settles with its captured modules, schemas, and gates, and every new operation requests a new grant. An activated service instance stays owned until runtime shutdown. The agents of one shared engine host settle with the module capture the host took when it opened. A module turned off while that host runs stays advertised there and refuses its calls.
Not: Cancelling running work when its module turns off.

## ARCH-RUNTIME-069: Model-config pruning reads the complete authoritative schema

Model-config pruning removes deprecated and unknown keys only against the complete authoritative schema or registry, never against the slots that a partial read requested. Destructive pruning is corrected at its completeness boundary, and pruning is never disabled.

Not: Turning pruning off to stop it deleting keys that a partial read did not know.

## ARCH-RUNTIME-070: The configuration reference is generated from the setting catalog

The configuration reference is generated deterministically from the setting catalog and the public schema, never written by hand.

## ARCH-RUNTIME-071: Startup reads the paired-device store only when it must

A terminal launch reads the paired-device store only when it is about to ask the person which project to open or to refuse the account home, so an established project opens without reading it.

Because: Startup responsiveness is load-bearing, and an established project needs nothing from the device store.

## ARCH-RUNTIME-072: A handed-over command is adopted once and completes once

The successor's host for the same conversation adopts each handed-over command (ARCH-RUNTIME-033) before its first model request. The executor keeps each command that no attached chat adopts, as its one durable record. Exactly one consumer retires each handover. In the same step it holds an ended agent command's completion for the conversation, or gives the end to the saved script that waits for it. A person's command reports only to the transcript. Publications are keyed by command, so a repeated delivery adds nothing. Only held completions, watch events and authorized trigger notices deliver background outcomes to an idle agent.

## ARCH-RUNTIME-073: Role and root-command selection precede composition

The executable selects internal roles and root help or version before application composition loads, and interactive runtimes complete required migrations before registries are built.

## ARCH-RUNTIME-074: One account-level owner clones remote projects

One account-level clone owner creates a project from a device-named repository through an owned command into a new folder that Flywheel names, so a device never names a path on the machine. The clone runs with the machine's own git credentials and no terminal prompts, Flywheel never holds a git token, and the clone outlives the device channel that asked for it.

## ARCH-RUNTIME-075: Diagnostic records carry identities, never content

A diagnostic record carries ids, byte counts, hashes, and kinds, never conversation content, tool output, prompt text, file content, or model-written text, and it is secret-redacted. Content has one home in the project store. A diagnostic names a fact by its identity instead of restating its payload. The debugging search merges the store and the diagnostics into one timeline.
Because: A copied message or payload makes the diagnostics stream a second, unbounded store of the content.

## ARCH-RUNTIME-076: One record marks each decision, and per-call paths stay below the default level

Each decision, state change, or finished unit of work writes one default-level record with the evidence it rested on. Every kill, termination, restart, replacement step, registration change, update outcome, and refusal names its cause once. A record whose rate scales with calls, requests, tokens, stream events, reads, or store changes stays below the default level. A start and end pair is one completion record with its duration, at the default level only on failure or slow work. Steady-state volume is a guarded budget: an idle service writes nothing, and a turn's records do not grow with its tool calls.
Because: A per-call record at the default level can fill the disk, and a full disk makes the store refuse model turns.

## ARCH-RUNTIME-077: Repeated conditions coalesce into one count

The first occurrence of a condition records in full, and its repeats within a window become one count that is reported when the window closes or the condition ends, through one coalescing mechanism per process. A condition that recurs across processes keeps its count in its durable record, and a condition that holds for every request records only when it changes.

## ARCH-RUNTIME-078: One registry decides how loud each record family is

One diagnostics registry assigns every typed record family one tier: informational, notable, which reaches the default level only for a record that its producer marks failed or slow, or debug. A producer never chooses the level of a typed family, an undeclared family records at debug, and the registry and its producers agree in both directions. Work that nothing awaits records its failure once, through the handler that owns it.

Not: A producer that raises its own records to the default level because one record looks useful on its own.

## ARCH-RUNTIME-093: A service's event loop never writes its diagnostics file

The account process and the executor format each diagnostic record on their event loop and hand the line to one writer thread, which writes the lines in call order. The queue is bounded, and a record beyond the bound is dropped and counted. Every exit waits a bounded time for the writer, so only a kill, a crash, or a power loss loses queued records.

## ARCH-RUNTIME-096: Awaited lock steps and file publication run on a Worker

In the account process and the executor, the awaited steps of a file lock run on one publication Worker, on the directory that the caller holds open. An edited file is published and read back there as one step. Exclusion and durability do not change. A lock window that must not yield runs on the caller's thread, and so does every step on Windows.
Because: A loop inside a synchronous file call stalls for as long as the kernel pauses the file system.
Not: The configuration lock on the Worker, because a blocking window on that lock holds the event loop that receives the Worker's answer.

## ARCH-RUNTIME-079: A headless channel settles on current totals

A headless channel settles only when the root's work is no longer busy and the root's totals state every usage that the work recorded. After a cancel, it waits only until the root's own turn has stopped, which the same runtime query states, and the work that the turn launched keeps running. A budget read after settlement therefore states the whole turn. A totals read that fails ends the turn with an error.
Because: A client that sums usage would otherwise miss the last model request of every turn.
Not: A channel that reports stale totals as settled.

## ARCH-RUNTIME-097: Each agent works in one execution environment

An execution environment answers an agent's environment facts, workspace tool calls, processes, path checks, file capture, and landing. The project's computer is one implementation, where landing has nothing to do. A cloud machine is the other. The agent loop, the prompts, and the handoff checks ask the environment and never the local disk. Instruction files always come from the project's computer.
Because: Code that assumes an agent's files are on the local disk is wrong for a cloud machine.
Not: A check for cloud machines at each caller.

## ARCH-RUNTIME-098: A cloud machine runs only workspace tools

The runner host, model requests, Flywheel logins, store, and session control of every agent stay on the project's computer. A cloud machine runs only workspace tools and their processes, for one agent and the children that share its directory (ARCH-SESSIONS-058).
Because: Builds, tests, and searches saturate a computer, while an agent loop mostly waits for its model.
Not: A whole Flywheel on each machine, which puts a login beside the agent's commands and needs a second writer of history.

## ARCH-RUNTIME-099: Only the provider states that a cloud machine ended

Silence, a closed connection, and an unanswered question never prove that a cloud machine ended. The runtime counts silence only while its own event loop runs, then connects again and asks the provider. A machine that runs but stays silent past a bound is ended through the provider. It counts as lost only after the provider confirms the end.
Not: Starting a second machine while the first can still run.

## ARCH-RUNTIME-100: Captures bound what a lost cloud machine costs

A cloud machine captures its agent's execution directory after each call that can write, and at a bounded interval while a command runs. The project's computer keeps the newest capture and unpacks it only for a landing or a loss. A new machine starts from that capture. Repeated losses without progress between them end the attempt.

## ARCH-RUNTIME-101: One hold names each cloud machine

A main chat requests a worker only on workspace use and releases it after changes land and active commands settle. A subagent or workflow agent requests a machine once it has a session and a slot, so that its start overlaps the first model request. A hold (ARCH-SUBSTRATE-024) that names the request is written first, so a repeated request returns the same machine. A runtime that leaves during a launch keeps the hold, and the next one repeats the request. The machine ends when its agent settles, after its landing. A planned replacement keeps it.

## ARCH-RUNTIME-102: A runtime ends only unclaimed machines of its own

Only the exclusive project holder can recover a run from another lane. It verifies the project and installation locally and uses the original lane's identity, access assessment and image for that run. Holds and saved work keep their original owner across writes and replacements. Unverified work stays in place. Cleanup checks unclaimed machines only on the serving lane's own project images. A copied project acquires no machine.
Because: Several computers and lanes can use one cloud account and one project path.

## ARCH-RUNTIME-103: One image prepares the machines of a project

Unrelated projects share one prebuilt public Flywheel base image for the same runtime and tools. Each project has one private machine image per lane and installation. Its Docker build adds the project files and runs the repeatable setup script, tracked or not. Each launch transfers file changes and repeats setup only for a different script or dependency files. The account service rebuilds one image version at a time for changed build inputs, a missing image, or an explicit request. Source edits alone never trigger a rebuild. The active image serves until its replacement is ready.

## ARCH-RUNTIME-104: An agent's placement is decided once

One launch owner decides from the project's setting and the launch whether an agent works on a cloud machine or on the project's computer. It records the decision with the agent's session, and restarts and Resume keep it. A machine that cannot start never moves the agent.

## ARCH-RUNTIME-105: Agents that start together share one capture

The files of an execution directory are captured once for all agents that one step launches there. That capture is the first state against which their landings merge (ARCH-TOOLS-096).

## ARCH-RUNTIME-106: An account service runs model work as a task of a project's executor

A module's account service that needs a model names a task that the same module contributes, and the project's executor runs it. The task opens a closed project unless released, keeps it open, and does not delay a planned replacement. A task that the end of an executor or a project cut runs again in the next one, so it must be repeatable. A stop of the account service never reads as a failure of the task.
Because: The account placement invokes no provider and no tool (ARCH-RUNTIME-010).

## ARCH-RUNTIME-107: The account service owns each unattended setup

Interactive clients report project opens. The account service checks global consent and enrolls eligible projects with the existing identity without blocking startup. Background wakes, headless commands and project tasks do not enroll projects. One durable job per project records the destination, failures and build count before each attempt. Repeated starts join it. Restarts keep the limit. Removal cancels the job. Changed instructions or skills start a background assessment using the project executor's agent context sources. Ordinary image refresh asks no model (ARCH-RUNTIME-103).

## ARCH-RUNTIME-108: Managed remote setup supplies a host to ordinary machine setup

The host owns the project and its cloud installation. Only the existing execution environment owns workspace tools and returns changes there.
Because: A second coordinator would give one project two owners of its files and running commands.

## ARCH-RUNTIME-113: Review reads diffs from Git on demand

The Review module owns private session records of commit ownership, incorporated upstream revisions, publication commits and each repository's last reviewed state. Git is the only source of diffs. Review reads diffs only for an open review. For a session that a client shows, it also reads the totals of the same comparison in the background. It does so when the session's view is taken, a turn ends, its recorded branch changes, or a review is finished, never on a timer. Every read runs in bounded and cancelable processes outside the executor thread.

## ARCH-RUNTIME-114: A commit belongs to the session whose Git command made or pushed it

A commit belongs to a session when that session's Git command made it in the command's worktree, or pushed it, and no other session's Git command could have. Timing alone never decides.
