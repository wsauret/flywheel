# Protocol Architecture Intent

This file states how the runtime and client contract and the client rendering boundaries are organized.

## ARCH-PROTOCOL-001: The runtime client protocol is the only client boundary

Every client reaches runtime state only through the one typed runtime client protocol: it dispatches typed mutations and workflow operations, reads snapshots, performs bounded or query-only reads, and subscribes to live patches. No client reaches around that boundary to runtime stores, the session manager, queue internals, the database, or provider streams.

Because: A client and the runtime never share memory, so any other path is a hidden second contract that drifts.

Not: A client that reads a runtime store or the database directly for a faster view.

## ARCH-PROTOCOL-002: Clients render derived state and send actions

A client renders state that the runtime derives and sends actions to the runtime. It never owns workflow transitions, fact publication, workflow-view projection, session lifecycle or persistence, runner creation, handoff validation, or tool execution. A client derives a session's state from the protocol-fed session catalog, and its hooks own only UI composition and local input state.

## ARCH-PROTOCOL-003: The published protocol is a pure, self-contained contract

The protocol layer owns every mutation, query, patch, and snapshot shape, their schemas, the patch classification and delivery-policy table, the call-policy table, and the shared client core. It depends only on runtime-neutral foundation code, so an editor host, a browser, and an edge worker all compile against it directly. Every client and host outside the source layers compiles against the protocol layer and nothing else in the source tree, and a build gate enforces that closure.

## ARCH-PROTOCOL-004: Transports change framing, never semantics

The account-service socket, the authenticated loopback WebSocket, the relay reverse transport, and the in-process test transport are equal transports of one protocol, served by the same handlers over the same frames. A transport changes framing, admission, and lifetime, never call, cursor, or recovery semantics. A transport that crosses the untrusted relay seals every frame below the protocol under a key that only the paired ends hold, and the protocol itself carries no credential.

Because: Clients on different transports must not drift in call or recovery behavior.

Not: A relay-specific or browser-specific variant of calls, cursors, or recovery.

## ARCH-PROTOCOL-005: Each public transport has its own admission authority

The account socket requires owner-only filesystem access and the private account credential before a project selection. The project web transport binds only to loopback and requires the project's unguessable token and an exact Origin match. The relay's authority is pairing plus end-to-end sealing: the runtime admits only device keys recorded at pairing, verifies each one regardless of what the relay admitted, and the relay never reads a frame.

## ARCH-PROTOCOL-006: Protocol bytes flow only after an authenticated, ready attach

Every account socket connection authenticates, and one that carries runtime protocol bytes first selects its canonical project and waits for that project to become ready. A client's call deadlines start only after the attach completes.

Because: A cold project open can run a historical migration for longer than any control-read deadline.

## ARCH-PROTOCOL-007: Hub and project addresses never mutate on a plain read

A plain hub read names no project and changes nothing. Only an admitted request wakes a project (ARCH-PROTOCOL-083). Only a ready project gives its token-bearing link. A project address starts the project only for a page load or same-origin socket request and refuses cross-site requests. Automatic browser reconnects cannot wake another lane or a released project. Each address answers only for its exact host. A project page reveals nothing about the project before key admission. Projects have distinct stable ports, so no two share an origin or its stored browser key.

## ARCH-PROTOCOL-083: The account hub admits only a browser that holds its key

The account hub names projects, gives their links, and starts or removes one only for a request with the browser key of its lane, its exact host, and its exact origin. The account service gives the web command a link with a code. A browser exchanges that code once, within minutes, for the key, and keeps the key for that origin. The key outlives the service process.
Because: A browser sends a cookie to every port of its host, and other users of the machine can read the command line that opens a browser.
Not: The key in a cookie or in the opened address.

## ARCH-PROTOCOL-008: A relay control channel carries only announcements and its own client files

Each relay control channel announces one placement and the identity of the web client that its process serves, and carries nothing else except, on request, that client's phone files for the same identity. It never answers for another identity or file, and nothing on the project's computer listens for remote access.

## ARCH-PROTOCOL-079: The relay finishes a requested client file for later phones

When a phone requests a client file that the relay lacks, the relay streams it from a machine serving that client identity. A transfer already underway continues if the phone leaves. The relay keeps only complete files within its limits and serves them only for the same identity. A cache write failure does not fail the transfer to the phone.

## ARCH-PROTOCOL-009: One sequencer is the sole ordering authority

Every live patch carries its domain and cursor identity, a position minted by the one runtime sequencer from a global monotonic source, and its predecessor position on that cursor. Publishers supply payloads only, no read mints a position or resets a publish chain, and snapshot positions are observations. The data that a snapshot returns determines what it covers, and no workspace watermark substitutes for a transcript read. Replacing the executor never resets the account's sequencer.

Because: Clients can reason uniformly about continuity only when one authority orders every cursor.

Not: Unsequenced event delivery, or one independent position space per publisher.

## ARCH-PROTOCOL-010: Every live domain declares delivery policy, patch content, and intake

Every client domain declares exactly one delivery policy: durable resnapshot through an authoritative bounded read, latest-collapsible replacement by the complete latest view, or query-only with no live stream. It also declares whether its patches state whole values, which are idempotent, or changes; a latest-collapsible domain always states whole values. The domain set, the policy table, and the client intake bindings are coupled at compile time, so a domain without recovery behavior or a receiver fails the build.

Because: A missing intake otherwise surfaces only as a silent stale-state bug at runtime.

## ARCH-PROTOCOL-011: Publication is on change, and every read states the domains it seeds

The account's public bus publishes a whole-value patch only when it differs from what receivers last saw on that cursor, from a patch or a later read. A declined patch mints no position, so no receiver sees a gap. Change patches and invalidations always publish. Every query names the domains that its answer seeds, and a read resets the bus's last-published value for exactly those domains, so a value that a read computed live is never suppressed afterwards.
Because: The executor's private bus is the exception and publishes every patch, since its one reader merges patches and answers some reads from history.

## ARCH-PROTOCOL-012: Ordered intake is one shared classification with one recovery path

Runtime and client receivers evaluate one shared patch classification. A cursor identity mismatch or a predecessor beyond the held position is a gap. A patch at or below the held position is stale, and anything else applies. Held patches replay in position order. A gap that cannot close within the receiver's bounds recovers by the domain's policy. Overflow, reconnection, store divergence, and freshness failure enter that same path. Only a whole-family snapshot replaces the family baseline. Concrete snapshots and partial batches update only their named cursors. Held patches are bounded, and overflow releases them and recovers by a fresh snapshot.
Not: A client that restates ordering locally or adds an alternate patch-application path for one failure kind.

## ARCH-PROTOCOL-013: Overflow becomes an invalidation, never a dropped connection

When the runtime bus drops a patch at its pending-delivery limit, every live domain receives a cursor invalidation on the same ordered lane after the queued backlog. Recovery reads the domain's authoritative snapshot, not the last published payload. A connection's outbound queue drops its oldest frames, never the connection. It appends one overflow invalidation that the sliding queue cannot discard, stamped with the newest patch position it was offered. Receivers whose read already covers the dropped frames ignore it, and receivers behind it read again. Repeated drops before a drain share one invalidation, with no reconnect or polling timer.
Because: A client that falls behind must stay attached and catch up in place.
Not: Dropping a slow connection, or recovering from the last published payload.

## ARCH-PROTOCOL-014: A lane is the unit of attach and of seed reads

A lane is one attach of a client connection: it opens when the event subscription reaches an open socket and ends when that subscription ends. A lane's end reaches every receiver as one reconnect invalidation. The receiver voids what the lane covered, reads nothing during the break, and reads its whole view once when the next lane opens, never at construction. Every other invalidation reads at once, and a read lost with its lane reports no failure and does not retry, because the next lane reads it again.
Because: Reading during a break or at construction multiplies reads and races the attach.

## ARCH-PROTOCOL-015: A read started at lane open sees everything the lane does not carry

The runtime serves a call written after a subscription on the same connection only once that subscription is registered, failed, or exited; a call written before any subscription is served at once. So a read that starts when a lane opens covers every change that the lane does not deliver, and no position travels in the connected frame.

Not: Carrying a start position in the connected frame to stitch the first read to the lane.

## ARCH-PROTOCOL-016: Calls wait for the next lane instead of failing

While a connection is connecting or recovering, it holds each call for the next lane instead of failing it. A best-effort call's wait counts against its deadline. On the new lane, a session's output watch reaches the runtime before that session's transcript reads. A session hold that waited for the lane is dropped, because holds end with their connection and every holder holds again. A mutation lost with its lane has an unknown outcome. Its owner resends it only when the runtime answers a repeated copy as a receipt of the first.
Not: Replaying every call that was in flight when a lane ended.

## ARCH-PROTOCOL-017: Residency decides what a client keeps live

A client that keeps several sessions resident has one shared residency for each connection, which is the only listener on that connection's lanes and hands each session its lanes. At a lane break, every resident session that no surface shows goes dormant: it reads nothing on the next lane and the client holds no runner and no detail on the runtime for it. A dormant session wakes when a surface shows it, first adopting any coordinate rebase withheld while it slept. Receivers that serve the whole client attach to lanes directly.

## ARCH-PROTOCOL-081: A workflow reading outlives the card that shows it

The shared client core owns the workflow readings of every client. A reading stays live after its last surface closes, and a workflow that runs in an awake resident transcript is read before a card shows it. Each patch reaches its workflow by id, so its cost does not grow with the number of kept workflows. A bounded number of readings that no surface shows is kept, and the least recently used leaves first. After a lane break, a workflow reads again when a surface shows it or an awake transcript names it as running.

## ARCH-PROTOCOL-018: The shared client core owns all client-independent behavior

The protocol's shared client core owns the self-recovering connection with its lanes, health, and silence deadline. It owns the held views, cursor intake, the session reading family, and held detail. It owns the transcript store, delta application, and the fold into rows, read runs, and dividers. Every client, the terminal included, uses that core and adds only presentation bindings. Rules on transcript content and divider placement live in the fold, never in a client.
Because: Two clients that each restate reading, recovery, or transcript rules drift apart.
Not: A per-client copy of recovery, residency, delta, or transcript-fold logic.

## ARCH-PROTOCOL-019: Background read retry has one owner in the client core

The shared held views own retry admission for background reads. A failed read that its lane did not lose retries with backoff while the lane stays open. A lane break or disposal cancels pending retries. The last view stays visible until a read or patch replaces it. Readers on one query transport share one failure notice that reports each read episode once, subject to the runtime-health rule in ARCH-PROTOCOL-025.

## ARCH-PROTOCOL-020: Every unary call declares lossless or best-effort delivery

Every unary runtime call is classified in one policy table. User actions and mutations are lossless and have no client-local deadline; runtime failure routing and the process watchdog own their liveness. Retryable reads are best-effort with a named bounded deadline, and a call without a delivery class is a protocol defect.

Because: A timeout cannot distinguish an action that was never delivered from one whose answer is late.

Not: Client deadlines on mutations.

## ARCH-PROTOCOL-021: The heartbeat deadline is the lane's only clock

One versioned protocol contract owns the heartbeat interval and silence deadline for every serving and client placement. The server merges heartbeats into every subscription, the client converts silence past the deadline into a failed subscription, and the transport carries no request-level ping of its own. The deadline spans many heartbeats because a heartbeat rides the same ordered lane as data. While a project opens, the service repeats the step it has reached on the same interval, and the client counts each report as a heartbeat, so no open is too long.

Because: A second, stricter deadline that a slow phone cannot meet would fail a healthy lane and reconnect it from scratch.

Not: A request-level ping or per-call liveness deadline beside the lane heartbeat.

## ARCH-PROTOCOL-022: Lane backpressure is an end-to-end byte window

The client transport acknowledges each stream chunk once, in order, after it enters its bounded buffer. The runtime's server protocol owns a fixed byte window per stream per connection. It sends batches at once while less than the window is unacknowledged, so a link that keeps up never waits for a round trip. A hold takes no writer lock, so query replies on the same connection continue. Below the window, each transport writer waits while its socket's unsent bytes exceed a fixed high-water mark, then resumes on drain. No transport discards or truncates a frame of an open connection.

## ARCH-PROTOCOL-023: Relay sockets prove liveness by heartbeat

Every relay socket, whether control, device, or data channel, follows the heartbeat rule with intervals and deadlines in the relay contract, and the relay answers pings without waking the machine's state. Silence is counted on the socket's own timer, a busy socket is never silent, and a data channel that ends by silence ends its lane at once. The relay watches for silence only while a device is connected, and socket liveness does not depend on durable relay storage, so no platform storage fault can end every socket of a machine.

Because: Without guaranteed traffic a wedged stream looks identical to an idle one.

## ARCH-PROTOCOL-024: Runtime failures cross as a small typed taxonomy

Runtime failures cross the client boundary as the smallest typed discriminant that clients consume, which separates Flywheel invariant violations from internal runtime failures. No call invents its own failure taxonomy.

## ARCH-PROTOCOL-025: Runtime health is derived once

The runtime publishes the executor's state and the account service's state as latest-collapsible workspace views. The shared client core derives the one runtime health that every surface renders from those two views and the connection's health. It ranks health by what a person can act on. A reconnect that heals is not a health state. A best-effort read that times out while the lane is silent is explained by the connection, not reported separately. Recovery uses the ordinary invalidation and resnapshot path, never a parallel mechanism.
Not: Each surface deriving its own health or rendering a reconnecting state.

## ARCH-PROTOCOL-026: Protocol evolution is additive and unknown frames are skipped safely

The public event boundary and the private executor intake skip an unknown event type, cursor scope, domain, or patch kind without ending the connection. Known frames stay strictly validated, and every writer validates a frame before publication. Skipping never advances a cursor, so a resulting gap recovers through the ordinary snapshot path. A client reports a skipped event once per signature and session, with only its descriptor and session identity. That report never blocks rendering or actions.

## ARCH-PROTOCOL-027: Query results decode by discriminant

A query result crosses the wire as an opaque value that the client decodes with the codec that its discriminant selects from one table. Broad protocol unions are schemas over their direct leaf members, so decoding never stops at an empty or partial structural branch.

Not: Decoding a result by trying each member of a union in turn.

## ARCH-PROTOCOL-028: Version and bundle identity are checked only at event attach

Every client states the protocol version it speaks at every event attach, and a web client also states its bundle identity. The runtime checks the bundle identity first and then the version, and refuses a mismatch with a typed refusal that names the release and protocol version it serves. The event attach is the one message that crosses versions: its fields keep their meaning in every version, a runtime ignores attach fields it does not know, and no transport checks versions.

Because: Bundle identity goes first because a page of another bundle reloads whatever protocol it speaks.

Not: A version check in a transport preface.

## ARCH-PROTOCOL-029: Each runtime serves the web client of its own build

A runtime serves only the web client of its own build, addressed by the one identity that the build alone authors. A page of another build fails its next asset request and reloads itself through its host. A development service builds the client inside its own source snapshot, so client edits and runtime edits change the same identity.
Not: A separately versioned web deployment.

## ARCH-PROTOCOL-030: Client replacement is one client-owned transaction

A web client answers a bundle refusal with one client-owned replacement transaction. It prepares the successor while input stays live, captures every input owner into one versioned checkpoint, and holds new input only for the final commit. A failure in preparation, storage, or the host releases the hold and leaves the live owners and saved bytes intact. The checkpoint embeds the existing reading state, hosts store it without decoding it, and unknown or malformed bytes stay saved and show a failure. Ordinary lane recovery never replaces a client.
Not: A second reading-state format for reloads, or replacing the client on ordinary reconnect.

## ARCH-PROTOCOL-031: The web client is one hosted bundle, and hosts relay its bytes

The editor, the machine-local browser host, the desktop app, and the phone's bootstrap mount the one bundle that the serving runtime built. The web client imports no host module. A host supplies only a socket layer, a capability object, and a theme, and never reconciles session or transcript state. The client branches on capability and container width, never on host identity. The editor host supervises the account service, relays protocol bytes undecoded, and answers capability requests. Its one extra connection carries only editor commands, and notifications while the client is hidden. A host notifier replaces the browser's.
Not: Porting the client per host, or letting a host keep its own session state.

## ARCH-PROTOCOL-032: One relay device client serves every relay-reached client

The Remote module's protocol home holds the device side of the relay as one client. Every client reaching a runtime through the relay uses it for pairing, presence, the machine and project picker, wake, project creation and release, and the sealed socket. It holds no device storage. Its host supplies the device key, paired machines, and last selection through one device store contract. Turning Remote off removes its contributions, and the kernel loopback browser path remains.
Not: A per-client relay implementation, or device storage inside the shared relay client.

## ARCH-PROTOCOL-033: Protocol domains are declared once, and every installed module has a protocol runtime

The kernel declares its domains in the protocol core. A module declares its domains, queries, and mutations once in its protocol home against the generic module protocol contract. Each declaration carries its whole delivery policy. The protocol registry derives every table from the declarations and imports only pure schema values, so every client can hold it. The runtime routes each read and mutation by discriminant with no module case. Composition constructs each installed module's protocol runtime, disabled or not. External hosts reach only a module's published protocol contract, never its runtime or rendering code.
Because: Disabling a module must not make its retained history unreadable in any client.
Not: Constructing protocol runtimes only for enabled modules.

## ARCH-PROTOCOL-034: Modules reach a client only through its slot map

A module reaches clients only through the slot map. Pure protocol selectors declare intro rows, status rows and header readings. Slots include a composer strip, a transcript row, a terminal prompt-frame label, a row above the web message box, Agents overview sections, surfaces opened by id and a terminal presence hook. Web also offers a count beside session search and rows in the header’s More menu. Each client’s registry lists one module object from its home. The slot host names no module, renders every registered contribution through one reader over its intake, and contains a render failure to its slot.
Not: A client host that branches on a module id.

## ARCH-PROTOCOL-035: An unknown module selection admits module contributions

Until a published module selection excludes a module, every client admits that module's surfaces and contributions. This lets a runtime-published command open its surface while the selection is still loading. A known exclusion removes the module's contributions and closes its open surfaces. Host-owned acquisition and bug-report surfaces remain available before the first connection.
Not: Hiding every module contribution until the selection loads.

## ARCH-PROTOCOL-036: The module projection that clients receive is display-only

The runtime publishes the selected modules, the derived Workflows mode, catalog warnings, and configuration errors in the secret-free runtime config snapshot. Clients render that projection and never derive capability authority or make safety decisions from it.

## ARCH-PROTOCOL-037: Commands cross as published descriptors that the runtime executes

The runtime publishes each command's name, aliases, menu position, target, and any surface it opens under a catalog revision. Clients copy no command name or order. A client invokes a handler with the descriptor id, argument, rendered revision, and applicable session id. Only a handler targeting the transcript in view can act on an editable agent session. The runtime checks the target and revision, runs the publishing composition's handler, and answers one closed outcome. Clients never run module handlers or special-case command ids. A command that only opens a surface opens it without a round trip.

## ARCH-PROTOCOL-038: Skills never cross the protocol as commands

The protocol carries no skill invocation and publishes no skill in the command catalog. A command that starts a method resolves the skill inside its handler, from the registry the runtime owns. The handler commits the rendered context as the session's next turn. No package id or body crosses from the client. The turn renders through the ordinary transcript path, with no private display channel.

## ARCH-PROTOCOL-039: The protocol transports, never redefines, config and consent semantics

Runtime config snapshots and mutations, and subscription-spend consent, cross the protocol as typed delivery only. The runtime config authority owns decoding, revision, mutation, application, and settlement, and the consent authority owns rederivation and mutation validity. Consent writes echo opaque envelope ids, the profile, and the authority incarnation and revision; the client's cursor position that they also carry is review context, never the compare-and-set authority.

Not: Using the client's cursor position as the consent compare-and-set.

## ARCH-PROTOCOL-040: Clients never own profile state

Clients render the runtime's scoped auth and provider-model views and send scoped profile and exact-account mutation requests, under the scoping rules of ARCH-PROVIDERS-015. A client persists no profile state and keeps no current-profile, eligibility, or provider-union value of its own.

## ARCH-PROTOCOL-041: Usage reads pin a generation and need the module

The runtime pins each usage operation's resolved scope (ARCH-PROVIDERS-015) to the acquired generation. Session statistics read the attached project's facts without provider I/O or a profile lease. Raw credit identifiers never enter protocol views, and every Usage read is refused while the module is disabled.

## ARCH-PROTOCOL-042: Generation readings are summary values

A session's own average generation speed is a value of the derived session summary, advanced once per recorded stream summary. Budget, detail, catalog, and broadcast answers read it from the summary and never fold a session's history on demand.

Because: Folding history per demanded session puts full replays on budget answers, and a client that shows many sessions turns them into an unbounded retry loop.

## ARCH-PROTOCOL-078: The session catalog does not wait for totals

The summary owner publishes available session readings first. When totals are still loading, it finishes them in the background and updates the held readings in place. A missing total is not a measured zero.

## ARCH-PROTOCOL-043: Update state is an account view in every workspace

Update state is account-global: the account's one coordinator publishes it with the effective policy into every open project's workspace as one domain, it is never session state, and no update request reaches a project executor. That domain is every client's sole source for update notices, status, and the setting, and clients render what it publishes without deriving it from the policy or reading release notes themselves. Every client takes update status words from the shared client core.

Not: A foreground session notice, or a second client copy of the update policy.

## ARCH-PROTOCOL-044: Notifications reach clients as whole episode changes

Notifications reach clients as a durable-resnapshot workspace domain that carries the episodes of the project and of its active auth profile. Its patches carry a raised episode whole and a resolution or dismissal by source and episode identity, so a client folds terminal state without inferring it. The action vocabulary stays closed, targeted auth actions carry only opaque account identity, and dismissal is one lossless mutation of one exact episode.

## ARCH-PROTOCOL-069: The background domain publishes held index rows

The background domain publishes the rows of each session's background index. The runtime holds the index of each session that a client follows, builds it once from durable facts, and advances it per change by the rows that the change touches. It publishes each changed row whole, or its removal. A client follows the index of each session it shows or keeps ready to show: the terminal its open tabs, its foreground session and its viewers' sessions, and the web client its resident sessions.

## ARCH-PROTOCOL-047: Session detail is held, never polled

Only the account's project control publishes session detail, as whole-row replacements. A connection holds a session's detail while it shows the session or reads one snapshot, and each hold ends only on its release or when the connection ends. The publisher reads only held sessions. It rereads one only when an input of its row can have changed, never on ordinary conversation appends. It runs one read at a time and publishes only rows that differ from what holders last received. Detail patches never reseed status, budget, workflow, or output domains.
Not: A per-parent child-list domain or periodic polling of detail.

## ARCH-PROTOCOL-048: Children use ordinary session surfaces

The runtime exposes a child session only through ordinary session projections, transcript reads, and admitted mutations. The child owns its viewport, and cards and activity rows link it instead of copying its transcript into the parent. The session catalog carries chats only, and that rule is enforced at its producer, never by filtering in each client. Workflow cards read workflow domains, never synthetic session rows, and client placement of a child changes navigation only, never runner, transcript, or lifecycle authority.
Because: The child is a real session, so ordinary projections are its single source of truth.
Not: A child-specific transcript or card model.

## ARCH-PROTOCOL-049: Clients hold child detail through passive resolution

A bare child id resolves through passive detail. Clients hold roots and child chains before snapshotting, release cursors with their last hold, and ignore patches for unheld sessions without fetching. Every client renders agent conversations in one shared child-session body, and workflow code supplies only header and navigation chrome.

Not: Activity-edge polling, or a parent children-list stream that duplicates detail ownership.

## ARCH-PROTOCOL-050: Controls derive from runtime admission, never navigation

Navigation holds belong to root chats; a child viewer holds read resources, not a runner claim, and closing it releases only the viewer. Messages, Stop, interrupt, resume, deletion, and read-only settlement derive from runtime-admitted actions and status, never from navigation, presentation state, or result text. Every client derives a child's controls and its Canceled or Canceled by the parent label from that admission.

## ARCH-PROTOCOL-085: Navigation follows place, never ownership

A client keeps the place where the person opened each child or workflow view. Escape, Close, Back, a parent control, the retry of a failed open, and an unsent draft of a finished child all read that place. A session's parent and a workflow's launching chat state ownership. Navigation reads them only when no place is known. Following a link from a view and going to a session by its id are two operations, and each has one owner in a client.
Because: A forked chat shows cards of runs that its source owns, so the owner is not always where the person was.
Not: Each opener passing its chat along, or a fork that counts as the parent of its source's runs.

## ARCH-PROTOCOL-088: The web client has one workspace and one view for each shown session

One shared workspace in the web client holds what every view needs: the session list, the resident transcripts, the readings, the outbox, the settings, the drafts and the running actions. Each session on screen has one view, which holds which session it shows, where Back returns, its bound actions and its own change signal. A change that concerns one view redraws that view only.
Because: Two owners of one session's state can disagree about it.
Not: A second set of selected-session fields in one store, or a complete store for each view.

## ARCH-PROTOCOL-051: Returned input has no per-child draft store

Input returned from a finished child belongs to the parent's existing draft owner and to the sending window's locally owned submission identity. No per-child draft store exists.

Not: A per-child draft store that keeps a finished child's unsent words.

## ARCH-PROTOCOL-052: Workflow display and addressing derive from the one tree in the shared client

The shared client core derives a workflow card's phases, progress, coverage, selection, and agent views, and resolves message, Interrupt, and Resume addresses, from the one operational tree. Every surface uses that same derivation and resolver, and no client recomputes coverage or selection or keeps its own copy of workflow status.

## ARCH-PROTOCOL-053: The runtime owns an activity's start time

One runtime status projection owns the displayed activity's start time and sends it with the activity in every status view, shared across snapshots and clients; output updates and client attachment never reset it. Clients count elapsed time from that runtime time, never from the turn's start or their own observation.

## ARCH-PROTOCOL-054: Transcript output has one absolute coordinate

Historical output derives from the authoritative conversation and workflow facts, and active output is the uncommitted tail of that same transcript. One read path serves windows across the durable prefix and the live tail. Deltas are minted in absolute coordinates at their write boundary, and recovery resolves exact block identities rather than content, timestamps, or old indices. A delta that does not apply against the held base is a divergence that recovers from the bounded authority, and the live tail is a serving tier, not a replay authority.
Because: Separate coordinates force offset translation, seeding, and restitching at every boundary movement.
Not: Separate durable and live coordinates, full-transcript snapshot recovery, or an in-memory replay ring or second output index without a measured requirement.

## ARCH-PROTOCOL-055: A transcript row keeps one identity from live to durable

Before a message publishes public output, its owner reserves the conversation entry identity it will commit under, and the live projection, any held record, and the final append carry that identity. Rows derive their identity from the entry and its canonical part position, so live and replayed rows reconcile in place, and a terminal correction replaces bytes without removing the row. Queued messages with reserved identities stay separate through delivery and restart, even when one request consumes several.

## ARCH-PROTOCOL-056: Output ships as the smallest true change from what clients hold

Every output change ships as the smallest true change from the copy that the session's clients last received. One owner per output cursor measures that change from the shipped copies. Every publisher ships through that owner in one synchronous step. An edit ships as a delta only when every read of the block gives the same base as the delta copy. Otherwise the block ships whole. While a read is in flight, every change ships whole. Appends, sliding windows, and pushes name their base so redelivery is idempotent. Nothing on the wire scales with a stream's accumulated state per change.

## ARCH-PROTOCOL-057: Output deltas reach only watching connections, and invalidations reach all

A transcript store watches its session on each lane before it reads it. A connection states its whole watch set at once. The account restates that set to each executor generation before later calls and on each reattach. The runtime sends output deltas only to watching connections. The executor measures and publishes deltas only for the union of watched sessions and forgets shipped copies of a session that leaves it. Output invalidations are never filtered, so a dormant session that wakes still hears a rebase. An executor that has received no watch statement ships every session's output.

## ARCH-PROTOCOL-058: Status settlement names real output publications

A settled status names only an output position that a real public publication of that session's committed output reached. When the runtime cannot prove that, it marks the status as needing recovery, and a client clears the mark only with its own authoritative tail read started after it saw the mark. Reads mint no public positions.

Not: Accepting another client's snapshot, a running read, or a workspace watermark as settlement proof.

## ARCH-PROTOCOL-059: Large bodies stay out of transcript rows

A live tool result over the inline limit leaves its row with a line count. A collapsed tool input body leaves a byte count. Clients read both bodies on demand. User message rows and tool rows carry an image count. A tool row also names each image, and a question row carries each image's media type and size. A client reads image bytes on demand. A body whose identity has retired returns an explicit missing result that the client never keeps as a body. Long streaming text splits into bounded appends applied in order.

## ARCH-PROTOCOL-060: Transcript recovery keeps the reader's window

Before the shared store commits or trims a window, the client supplies whether the reader follows the live end and the identities of the visible blocks. Recovery for a reader away from the live end asks for the whole resident window. The runtime returns its surviving blocks in one contiguous interval at one snapshot position. No budget or resident bound trims that interval. Paging and trimming protect the visible blocks. A page omission is not deletion evidence. An incomplete or failed response leaves the presentation non-current. Only authoritative absence retires a block.
Not: Recovering only the visible blocks, which takes away the loaded rows around the reader.

## ARCH-PROTOCOL-075: The terminal reads ahead through the transcript store

After the first tail read, the terminal loads the remaining pages of a mounted chat that fits its resident window. For a larger chat it reads ahead in the direction of scrolling, farther for slow reads. Background and requested pages share the same store and pending reads.

## ARCH-PROTOCOL-080: The phone prepares history beyond the rendered window

While the phone shows a chat, the shared transcript store reads the remaining history into memory in bounded pages. Scrolling uses the same pending reads and current pages in both directions. The client draws nearby rows ahead of the reader without moving the reading position or losing the live end. The store discards stale results. A hidden chat starts no further background pages. Detailed bodies still load on expansion.

## ARCH-PROTOCOL-061: Headless machine output is an ephemeral stream, not a projection

A direct task's machine-output stream is an ephemeral, process-attached stream derived from selected runtime events and ending in exactly one terminal result. It has no replay, resume, or durable sequence authority and is never a projection; durable facts remain the authority for post-run inspection.

## ARCH-PROTOCOL-062: Client UI state is surface-owned and patched in place

UI state is owned by the client surface that shows it, never by the runtime or the shared client core. Network data patches that state in place and never replaces it. PI-INTERACTION-062 states the behavior a person observes.

Not: Replacing surface state with a fresh snapshot after reconnect.

## ARCH-PROTOCOL-086: A client reading states whose it is and whether it is current

Every value that a client reads has one shared type that states whether it is being read, delayed, failed or ready and which scope it answers for. One rule decides what stays on screen, and one renderer per client draws that state. Writes accept only a value of the wanted scope. PI-INTERACTION-298 states the behavior a person observes.

Not: Undefined for an unread value, a value cleared before its read, or a surface that draws its own loading view.

## ARCH-PROTOCOL-082: A terminal owns once what its projects share

A terminal owns once the frame, theme, keymap, tab list, chat in front, key and paste routing, title, notices, paging, presence, chat list, and restart place. Each project with an open tab owns one connection and what is read through it: settings, drafts, prompt history, commands, and its view. That view stays mounted while the project has a tab, and takes keys and focus only while its chat is in front. A failure in one project's view leaves the others in place.
Not: A complete shell for each project, whose hidden copies compete for focus, title, and keys.

## ARCH-PROTOCOL-063: Client effects track causes, not the state they reconcile

A client store reflects domain slices fed by the protocol, not component trees. A client effect's tracked reads are its input contract. An effect that writes a target never also tracks that target. Reconciliation is idempotent. A fresh but semantically equal object from a snapshot or patch is never new authority. Pure derivation is a memo, not an effect.
Because: Runtime snapshots routinely republish unchanged meaning under fresh identity, and an effect that tracks its own target feeds back into itself.

## ARCH-PROTOCOL-084: The web client stores each reading place as it changes

One owner in the web client holds the reading place of every chat. It stores each change before the event that made the change returns, in the tab's storage and in storage that outlives the tab. A read never deletes a place. A restore that has not landed, an empty window, or a viewport that the browser clamped never replaces one.
Because: A phone can end a visible page without any page event.
Not: Saving the place only when the page hides or unloads.

## ARCH-PROTOCOL-064: Web styling values come from one token source

The web client's colours, font sizes, z-index layers, and container widths come only from its one design-token stylesheet and its width ladder.

Not: Literal colour or size values in component styles.

## ARCH-PROTOCOL-065: Terminal action buttons have one styling owner

Ordinary terminal action buttons render through one shared button component that owns padding, default colours, and hover and focus highlighting; callers own the action, keyboard routing, and progress text. Tabs, selectable rows, header chrome, and transcript-inline controls keep their specialized rendering.

Not: Copying button styling into a new clickable box.

## ARCH-PROTOCOL-066: Setting presentation crosses from the one setting catalog

Every client reads each setting's label, section, order, and control kind from the one setting catalog that defines the setting. No client types its own setting labels or row lists; a client chooses only how a row looks and how to obtain a device permission.

Not: Per-client copies of setting labels kept in step by a drift test.

## ARCH-PROTOCOL-076: Command menus use prepared workspace readings

As the workspace attaches, clients start reading the command catalog. The terminal also reads command use counts, which rank its menu, and the web client also reads workspace settings. Menu opening and filtering use the held readings without starting a fresh read for each keystroke.

## ARCH-PROTOCOL-077: The composer prepares attachments as they arrive

The composer starts preparing a file when the person attaches it. Sending uses the prepared bytes of the draft's attachments. An unfinished attachment cannot be sent as a path or an empty substitute.

## ARCH-PROTOCOL-067: Size limits are application limits that every transport carries

Every limit on what one message can hold is an application limit, derived from what the receiver can use, and the sender refuses input past it with its reason before anything reaches a transport. Framing and reassembly carry every complete message up to those limits, and split it into frames when needed, so that each frame with its header stays within the frame and queue budgets. Only the reassembly ceiling lies above the largest message that those limits admit, so it fails only a runaway producer.

Because: A transport that closes on an oversize frame reaches the person as a reconnect instead of as a reason.
Not: A frame cap as the only size limit a person can meet.

## ARCH-PROTOCOL-068: Pending questions cross from the durable question projection

Every client derives the question it docks at the prompt from the durable question projection, which committed question facts alone advance, never from transcript rows or runner state. The transcript's question row settles from the same committed answer, skip, or withdrawal on every settlement path, and a settlement that the runtime refuses returns its reason to the client. The account service holds the set of project sessions with a pending question, closed ones included, from the same facts and the same fold, so it answers while no executor runs. Clients derive every waiting mark from it.

Not: A dock derived from live transcript rows, which stays after a settlement that the live display never received, a question field on a session row, or a client request for each listed session.

## ARCH-PROTOCOL-070: The hosted phone page's install-time surface is fixed

The web app manifest fields and the home-screen head tags that a phone records when a person adds the hosted page to the Home Screen stay unchanged across releases, and a test pins them. The only per-install value is the start URL, which the page builds at each load to carry the browser's device identity and paired machines into the installed app. A fix for installed apps lands in page code, which every launch loads fresh.

Because: iOS records these fields once, at Add to Home Screen, and never reads them again, so a change reaches only new installs and strands every existing one.
Not: A change to a manifest field or a home-screen head tag that asks people to add the app to the Home Screen again.

## ARCH-PROTOCOL-071: One account feed reports projects and their chats

The account socket offers one feed of its lane's listed projects with their state and color preset and of each project's listed chats: title, latest turn, working, question, stop, and unread state. It follows open projects from the state that their compositions already hold, without holding them open. The service keeps the catalog between clients. A closed project's store remains authoritative. The service can resume a derived index only after proving its source and applying later changes. A reconnect starts from a current snapshot of whole rows. A client that lists or pages across projects reads this feed.
Because: A finished chat does not keep its project open, so a closed project can hold chats that need the person.
Not: Serving saved rows without checking the project store for changes by another process.

## ARCH-PROTOCOL-072: Stopped and unread chats cross as one project set

The account service holds, beside the set of sessions with a pending question, the project's stopped chats and each chat's unread state. It folds them from committed stop, start, receipt, and conversation facts as they are stored, with no read per change and none per listed session. It also holds the time of each chat's latest turn, from the same facts. It publishes them with the workspace snapshot and its patches, and in the account feed. Clients derive every stopped and unread mark, count, and notification from these views.
Not: A client that compares its own transcript with a local read position.

## ARCH-PROTOCOL-074: Opening the session list prepares message search

When the session list appears, the shared client asks the search owner to bring the message index current. The list and title matches do not wait. Message searches use the same index and advance it only through changes that remain. A later query cancels the search it replaces.

## ARCH-PROTOCOL-073: One selector groups the session list for every client

One shared selector files each chat under Needs you, Working or Recent and orders the projects and their chats. The terminal and the web client show Working across projects. Both supply local pins to order Recent within each project. A client that lists one project draws the result without the project level. The terminal and the web client hold no grouping or ordering rule of their own.
Not: A grouping rule in each client that tests keep in step.

## ARCH-PROTOCOL-087: The runtime decides which linked file a client reads

The runtime alone decides whether a linked file may be read, from its real location, and sends it in bounded pieces.
