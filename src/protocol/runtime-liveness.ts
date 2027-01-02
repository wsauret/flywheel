/** Wire compatibility, and the event-lane liveness and reconnect policy, shared by every runtime serving and client placement.
 *  Version 9: interrupt is the one resumable cut. Chat and workflow rows admit `chat.interrupt`,
 *  `chat.resume`, `workflow.interrupt`, and `workflow.resume`, a child row admits
 *  `subagent.interrupt` and `subagent.resume`, and a child's or model-launched workflow's row
 *  admits Stop as `background.terminate` on the `parentToolUseId` it carries.
 *  Version 10: status settlement barriers also carry opaque recovery requirements
 *  when final output has not yet been covered by the public output sequence.
 *  Version 11: an output delta changes live streaming tool text through keyed
 *  `streamingToolTextOps` (set, remove, or edits against the version last
 *  shipped) instead of `streamingToolTextAppends` and whole-map replaces, and a
 *  subagent card's children are compact rows without their bodies.
 *  Version 12: the `executor` workspace domain and the snapshot's `executor`
 *  field state what a person should know about the process that runs the
 *  project's sessions, and a refused workflow interrupt carries its reason.
 *  Version 13: the `service` workspace domain and the snapshot's `service`
 *  field state what a person should know about the account service that
 *  serves the project.
 *  Version 14: the update view's `refused` status names a release that a
 *  rollback refused while the account runs an older one.
 *  Version 15: the update view's `refused` status names the refused build by
 *  its build identity when it has the running build's version, and its
 *  `source-refused` status names the source that a dev service could not
 *  start and the proved snapshot of its checkout that it runs in its place.
 *  Version 16: the snapshot's `runtimeBuildId` names the code identity of the
 *  connected runtime process, or null when it cannot be known.
 *  Version 17: degraded transcript blocks admit the `agent_input` fact family.
 *  Version 18: authenticated project attaches carry transient `serve.startup.phase`
 *  records before ready. Starting and ready retain their shapes; older readers
 *  cannot consume phase frames, so the serving version must match.
 *  Version 19: tool rows carry `declaresEdits`, which alone makes a shell
 *  command an edit card; an older runtime never sets it, so a newer client
 *  would show its shell edits as commands.
 *  Version 20: ordered held session detail and workflow child admission.
 *  Version 21: `session_detail.release` lets go of a read detail apart from
 *  the activation; an older runtime would pass it to its executor.
 *  Version 22: a `workflow.launch` result and `launch.published` name the
 *  parent chat beside the child, so a client can show the chat that a launch
 *  with no origin created; an older runtime never names it.
 *  Version 23: a chat catalog row admits only chat actions and carries no
 *  workflow state, and a workflow view carries no runtime phase; an older
 *  runtime could send both.
 *  Version 24: the runtime serves a call that follows an event subscription
 *  on one connection only after that subscription is registered, so a
 *  client writes its reads beside the subscription; `runtime.connected`
 *  carries no position and no diagnostics flag; and a client reports one
 *  `lane_attach` timing record for each lane. An older runtime could serve
 *  such a read before the subscription and lose a change. An output delta
 *  changes a block the clients hold by an `edit` against the copy last
 *  shipped, and never carries the whole streaming tool-text map; an older
 *  client rejects the edit.
 *  Version 25: a message row from another session carries `from`, the
 *  sender's id, name, and relation and the words of the person it attached.
 *  An older client would show the message as the person's own.
 *  Version 26: one `session.send` takes a person's message to a chat, a
 *  subagent, or a workflow, in place of the chat send and the two child
 *  steer requests; a child row's input mode is `message` and its admitted
 *  message action is `session.send`; and a status carries `replyWaits`, the
 *  sessions it waits on for a reply. An older peer sends or reads the
 *  retired names.
 *  Version 27: the session domain `background` carries one invalidation
 *  patch, and the `sessionBackgroundWork` query answers the background
 *  index of a chat. An older peer rejects the patch and the query.
 *  Version 28: a workflow view shows the steps its workflow can still reach,
 *  and a step that runs only if an earlier step's handoff asks for it has the
 *  status `conditional`. An older client rejects the status.
 *  Version 29: the command catalog lists only the built-in commands that run
 *  now, and carries `offCommands`, the commands that only a turned-off module
 *  provides. An older peer reads or sends the retired `available` flag.
 *  Version 30: MCP rows carry applied scope, enabled state, fallback and opaque
 *  expectations; lossless MCP enabled/removal mutations report saved warnings.
 *  Config write failures distinguish definite non-application from unknown outcome.
 *  Version 31: a turn end and a run row can name `agent` as the actor of an
 *  interrupt, when a parent agent interrupts its own child. An older client
 *  rejects the actor.
 *  Version 32: the module vocabulary no longer names
 *  `provider-claude-subscription`, a binary module setting carries no
 *  `riskWarning`, and `settings.set_module` carries no `riskAcknowledged`. An
 *  older peer names the retired module or sends the retired field.
 *  Version 33: a workflow definition change names a `step` with the `aspect`
 *  that changed, in place of the retired `binding` and `registry` components.
 *  An older client rejects the component.
 *  Version 34: a workflow view step and an assignable step seat name their
 *  model seat by `contentId` in place of `skillId`. An older peer reads or
 *  sends the retired field.
 *  Version 35: an auth account carries its `plan` and an `attention` that
 *  names a refused login or an exited program, and a provider's `attention`
 *  can name a missing or unsupported program. An older client rejects the
 *  new attention kinds.
 *  Version 37: an auth provider names the `loginProgram` that owns an
 *  external login, in place of the retired `accountLabels`. An older peer
 *  reads or sends the retired field.
 *  Version 38: a provider's `attention` names only malformed stored data;
 *  the retired missing-program and unsupported-program kinds are gone, because
 *  Flywheel ships the engine that its external login runs. An older runtime
 *  can send a retired kind, which a newer client rejects.
 *  Version 39: a workflow transcript holds a `workflowRoster` block for the
 *  agents of a map or of a concurrent phase, a workflow view can carry the
 *  workflow's `tree`, an agent-specific output query reads the transcript
 *  of one agent of a roster, and the received-input query reads the
 *  handoff that agent received. An older client rejects the block and the
 *  queries.
 *  Version 40: `session.send` can carry `targets`, the lanes or steps of a
 *  workflow that an agent view's composer addresses. An older runtime
 *  rejects the field.
 *  Version 41: a workflow tree's join coverage names the required targets
 *  that the survey did not reach as `unsurveyed`, in place of `missing`,
 *  and a coverage join fills it. An older client rejects the field.
 *  Version 42: a workflow tree's join can carry `selection`, the kept and
 *  dropped counts of a dedupe, top, or quorum join. An older client rejects
 *  the field.
 *  Version 43: a workflow view can carry `launch`, the definition source,
 *  the verifier result, and the worst-case attempt count that its launch
 *  recorded, and a workflow card can carry the same words as `launch`. An
 *  older client drops both fields and shows no launch line.
 *  Version 44: the `workflowAgentReceived` query answers `handoffs`, every
 *  handoff that the agent received, which holds each output that its step
 *  reads beside the handoff of the step before it, in place of `handoff`.
 *  An older client rejects the answer.
 *  Version 45: a workflow tree can hold a `rounds` node, which is a loop
 *  over a map, and the group of each of its rounds carries `round`, its
 *  number and how it ended. An older client rejects the kind and the
 *  field.
 *  Version 46: a workflow view's `launch` can carry the verifier result
 *  `invalid` and `warnings`, what the launch of a workflow file warned
 *  about, because a launch runs a file that the verifier did not prove. An
 *  older client rejects the value and the field.
 *  Version 47: a `workflowRoster` block carries `live` as a list, one entry
 *  for each agent of the roster that runs now, because the agents of a
 *  roster run at the same time. An older client rejects the list.
 *  Version 48: an account's auth attention can carry the kind
 *  `program-cannot-start`, an engine that cannot start on this machine. An
 *  older client rejects the kind.
 *  Version 49: the module vocabulary names `adhoc-workflows`, the Ad hoc
 *  workflows add-on of Workflows. An older client rejects the id.
 *  Version 50: a workflow tree's group carries `mapId` and `stageIds`, the
 *  short ids that the step strip names a map and its steps by. A workflow
 *  view carries no `launch`, and a workflow card carries `warnings`, each
 *  warning of its launch, in place of its `launch` line. The
 *  `workflowAgentReceived` query is gone: an agent's transcript opens with
 *  the prompt that the agent received. An older client rejects the new
 *  fields.
 *  Version 51: shell rows carry `declaresMutation` in place of
 *  `declaresEdits`, and compact child rows retain `mutationChanges` after
 *  their diff bodies are omitted. An older peer reads or sends the retired field.
 *  Version 52: a workflow card carries `outline`, the bounded outline of
 *  its plan that its card draws, in place of `progress`, and carries no
 *  tool rows of the workflow. An older client rejects the field.
 *  Version 53: the role group `steps` is `briefs`, the role `step-agent` is
 *  `workflow-agent`, and a workflow seat is `brief.<briefId>`,
 *  `brief.<briefId>.persona.<role>`, or `brief.<briefId>.at.<definitionId>`
 *  in place of `step.<contentId>`, `.agent.`, and `.at.<stepId>`. The
 *  runtime config carries `workflow.max_attempts` in place of
 *  `workflow.max_steps`. An older client rejects the group and misses the
 *  seats.
 *  Version 54: a workflow tree holds phases, agents, and repeats, and each
 *  phase of a stream is a phase of its own. A workflow view carries
 *  `attempts` and `attemptsStatus` in place of `steps` and `stepsStatus`,
 *  each attempt names its `definitionId` and `briefId`, and a workflow card
 *  entry is `single`, `parallel`, or `list`. A transcript names a divider
 *  `divider` in place of `stepBoundary`. A `workflow.launch` carries
 *  `agents` in place of `steps`, the command catalog carries
 *  `assignableBriefs` with each `briefId`, a definition change names an
 *  agent record `agent` in place of `step`, and execution evidence names
 *  the workflow attempt of a request `workflowAttemptId`. An older peer
 *  rejects the new shapes.
 *  Version 55: a workflow card carries `card`, the bounded fold of its plan
 *  in phases with their agents as a tree, their units by state, and the
 *  counted rest, in place of `outline`, and may carry the workflow's name
 *  as its `label`. The session domain `workflow_live` and its query
 *  `workflowLiveSnapshot` carry the live state of every running or
 *  interrupted agent, which a `workflowRoster` block no longer carries as
 *  `live`. A workflow attempt names the `persona` of its agent record. An
 *  older peer rejects the new shapes.
 *  Version 56: a workflow has no transcript. The `workflowRoster` block
 *  kind is gone, and `outputWindow` and `outputRange` answer a workflow
 *  session with an unavailable range. The agent-specific output query names
 *  its `target`: an attempt, or the follow-up conversation, which a workflow
 *  view marks as `followUp`. The mutation
 *  `workflow.restart` and the admitted action of the same name run a
 *  workflow whose saved progress is damaged again from its recorded
 *  request, in place of the `explicit-message-required` refusal of a
 *  Resume. An older peer rejects the new shapes.
 *  Version 57: a workflow card's phase of named agents that has not
 *  started lists its agents as `agentNames` in place of a `detail`, and a
 *  workflow view's `name` is the run's name: the title that its launch gave
 *  it, or its workflow's name when the launch gave none. An older peer
 *  rejects the new shapes.
 *  Version 58: clients no longer launch workflows directly. The
 *  `workflow.launch` and `workflow.slash_launch` operations and their launch
 *  results are gone. The command catalog no longer carries workflows or
 *  assignable briefs.
 *  Version 59: the module vocabulary no longer names `adhoc-workflows`.
 *  Workflows alone governs workflows that agents write. An older peer that
 *  names the retired id is refused.
 *  Version 61: clients report coalesced background-read failure episodes through
 *  the `background_read` diagnostic. An older runtime rejects this diagnostic.
 *  Version 62: transcript recovery accepts exact resident-span anchors and
 *  returns authoritative block membership. An older runtime rejects the anchor.
 *  Version 63: the background index lists a workflow as one row with its
 *  `progress` and no row for each of its agents. A newer client rejects the
 *  `workflow-agent` rows of an older runtime.
 *  Version 64: every client states its `protocolVersion` at each event
 *  attach, and the runtime refuses another version, or none, with the
 *  `protocol-mismatch` error kind, whose `runtime` names the release and
 *  protocol version the runtime serves. The attach ignores fields it does
 *  not know, so this refusal reaches a client of any later version. An older
 *  runtime rejects the attach.
 *  Version 66: roles snapshots and patches carry an assignments map plus the
 *  runtime-resolved serving seat. Older clients read a plain role map and
 *  cannot identify the session-local picker target.
 *  Version 67: a `session.send` whose submission the runtime already holds
 *  answers `ok` with that submission in `confirmedSubmissionIds` and records
 *  nothing, so a client sends again by itself a message whose answer its
 *  connection lost. An older runtime records such a copy a second time.
 *  Version 68: model roles no longer carry the `briefs` group. The Workflow
 *  Agent role belongs to `agents`. An older peer accepts the retired group.
 *  Version 69: project notification episodes can omit their action. An older
 *  client rejects a snapshot or patch that contains an actionless episode.
 *  Version 70: a `chat.open` may name its chat by `sessionId`. The runtime
 *  opens that chat once and answers a copy with the chat that exists, so a
 *  client sends again by itself an open whose answer its connection lost.
 *  An older runtime opens a second chat for such a copy.
 *  Version 72: composer-return claims require the sending client's submission
 *  IDs. An older runtime can give the text to another attached client.
 *  Version 73: paid-use modes no longer carry `canEnable`, and unavailable
 *  settings carry a settings-read failure message instead of a usage failure.
 *  Older clients reject these auth views.
 *  Version 74: `workflow_live` patches are `workflow_live.changed` changes
 *  that carry only the agents that moved, in place of whole
 *  `workflow_live.updated` views. Each version's decoder drops the other's
 *  patch, so a workflow card of an older client would stop moving.
 *  Version 75: `output.watch` states the sessions whose live output a
 *  connection follows; the runtime sends output deltas only for those, so
 *  an older client would see every transcript stop moving.
 *  Version 76: the streamed character count moves from status to output
 *  deltas and reads, so status patches carry only what every client shows.
 *  An older client would decode no status.
 *  Version 77: a runtime fault states its automatic report as one `report`
 *  outcome, sent, failed, or not sent from a build that is not a release, in
 *  place of separate report fields. An older client would show no report
 *  outcome.
 *  Version 78: a `mutationFiles` query may ask for `previews`, and its page
 *  then carries each retained file's collapsed preview text, so a collapsed
 *  diff has its final height without patch reads. An older runtime rejects
 *  the query.
 *  Version 79: a status carries `processorHeldToolCallIds`, the shell
 *  commands that processor admission holds. A client of this version would
 *  decode no status from an older runtime.
 *  Version 80: a workflow's live view holds every agent that started, each
 *  with the active time of its session, and a workflow's detail carries the
 *  intervals in which its run was active, so every client counts only active
 *  time for an agent and a phase. An older client reads a settled agent as
 *  one that runs.
 *  Version 81: an update status may be `no-repository`, for a build that
 *  names no release repository and so never updates itself. An older client
 *  would decode no update view from such a runtime.
 *  Version 82: a session's change review covers the sessions it launched,
 *  and each changed file names the launched sessions that changed it in
 *  `writers`. An older client would decode no review from such a runtime.
 *  Version 83: a model option names each provider with its full name, its
 *  short name, and whether it would serve now, and no longer names the
 *  model's API family. An older client would decode no model options from
 *  such a runtime.
 *  Version 84: the command catalog carries no skill commands and the
 *  `inline.invoke` mutation is gone, because skills are agent methods that
 *  no person types. An older client would decode no command catalog from
 *  such a runtime.
 *  Version 85: the session domain `background` carries the rows of a held
 *  index, each changed row whole or its removal, in place of the retired
 *  `background.changed` invalidation, and a client orders the rows. An older
 *  peer rejects the patches.
 *  Version 86: a tool row may carry `endedAt`, when the work that outlived
 *  its call ended, such as a background command, so every client states how
 *  long the command ran. An older client rejects such a row.
 *  Version 87: the session domain `side-question-request` ships a running
 *  side answer as `side-question-request.appended` patches of the text it
 *  gained, and a client that missed one reads the request again. An older
 *  client rejects the patches.
 *  Version 88: `model.save_effort` and `model.reset_assignments` require the
 *  `expected` profile-config entry of each role they write, and a model
 *  assignment row carries that entry as `configured`. The runtime refuses an
 *  older peer's mutation, and an older client rejects the rows.
 *  Version 89: the `chatSettlement` query answers whether the work that a
 *  chat's launch tree owns has ended, or with scope `turn` whether the
 *  chat's own turn has stopped, and the `settlement` workspace domain
 *  carries `settlement.changed`, a wake with no content. An older peer
 *  rejects the query and the patch.
 *  Version 90: the `restartReadiness` query answers whether a restart would
 *  bring the account service back, and the `service.restart` mutation
 *  restarts it from a web client. An older peer rejects both.
 *  Version 91: the `waitingSessionsSnapshot` query answers which sessions of
 *  the project wait on a question, closed ones included, each with the time
 *  its question opened, and the `waitingSessions` workspace domain carries
 *  `waitingSessions.changed` with the whole set. An older peer rejects the query and the patch.
 *  Version 92: a system row may carry `watch`, the watch whose event or end
 *  it shows, and a command row of the background index may carry `watch`.
 *  An older client rejects such rows.
 *  Version 93: the `unreadChatsSnapshot` query answers which chats of the
 *  project stopped for the person unread and which hold unread messages,
 *  and the `unreadChats` workspace domain carries `unreadChats.changed`
 *  with the whole view and the stops that the change announces. The `chat.presence` mutation reports the chat that
 *  the person is at on the connection, and `chat.mark_read` and
 *  `chat.mark_unread` mark one chat. An older peer rejects the query, the
 *  patch, and the mutations.
 *  Version 94: the unread chats snapshot and `unreadChats.changed` carry
 *  `turns`, the time of each chat's latest turn, which a session list orders
 *  by; a patch carries only the times that its change moved, and a client
 *  that misses a patch reads the snapshot again. An older client rejects
 *  the snapshot and the patch.
 *  Version 95: Google Antigravity is a module that is off by default, and its
 *  module switch is the only switch. A binary module setting may carry
 *  `turnOnWarning`, which a client shows before it turns the module on. The
 *  per-profile switch that unreleased version 94 peers sent, and no release
 *  shipped, is gone: the config view's profile carries no
 *  `allowGoogleAntigravity`, `config.mutate` takes no such setting,
 *  `auth.login` carries no `turnOn`, a login result is never `needs_opt_in`,
 *  an account attention is never `turned-off`, a model assignment is never
 *  refused as `turned_off`, and a capacity notice's `wait.reason` is never
 *  `turned_off`. An older peer rejects the warning field or sends or expects
 *  a removed one.
 *  Version 96: the experiment view carries the segment's `noiseFloor` and
 *  `proxy` standing, and each run its `label` and `proxyValue`. An older
 *  client rejects the view.
 *  Version 97: a tool row carries `executionCwd`, the directory that its
 *  call ran in, and a `mutationFiles` query may name that directory, which
 *  its display paths are then relative to. An older peer rejects the field.
 *  Version 98: the session Changes review is gone. The `sessionChangeSummary`,
 *  `sessionChanges`, and `sessionChangeDiff` queries, the
 *  `session.changes.undo` and `session.changes.set_viewed` mutations, and the
 *  `changes` cursor domain with its `changes.changed` patch no longer exist.
 *  An older client sends requests that this runtime rejects.
 *  Version 99: clients report each transcript rejoin that failed or ran slow
 *  through the `transcript_rejoin` diagnostic. An older runtime rejects this
 *  diagnostic.
 *  Version 100: module settings require a task topic instead of an optional
 *  group. Switches carry a separate shortcut rank and provider role. An
 *  older peer cannot place the rows or identify model providers.
 *  Version 101: provider model views carry the new-model default. Its
 *  mutation and result require an exact target. Auth status carries the
 *  eligibility revision instead of a profile switch. Profile-scoped module
 *  settings now require a profile target, which older clients omit.
 *  Version 102: the catalog includes the terminal's former local commands.
 *  Older peers cannot open their surfaces or serve `fontStatus` and
 *  `font.install` on the machine running Flywheel.
 *  Version 103: a tool row carries `imageCount`, the number of images of its
 *  result, whose bytes `outputBlockBody` returns, and `imageText`, the lines
 *  that name them. An older peer rejects the fields.
 *  Version 104: the config view carries `header`, the chosen header readings
 *  in order, and `headerTabs`, and `config.mutate` writes both. The `header`
 *  command opens the `header` surface. A setting's problem can have the
 *  reason `unknown-entry`. The workspace domain `github_status`, read with
 *  `githubStatusSnapshot` and patched by `github_status.changed`, holds what
 *  GitHub says about the branch of each held directory. An older peer rejects
 *  the fields, the writes, and the domain, and cannot open the surface.
 *  Version 105: a workflow view no longer marks a follow-up conversation or
 *  lists the earlier generations of an attempt as `history`, and a workflow
 *  agent's membership is always an attempt. An older client rejects an
 *  attempt without `history`.
 *  Version 106: a tool row carries `noMatch` for a search command that ran
 *  correctly and found no match, which no tool group counts as failed. An
 *  older peer rejects the field.
 *  Version 107: `speed` is saved beside a role's model and effort. The save
 *  mutation takes it, also alone without a model and an effort, and the
 *  expected entry, the assignment rows, the option rows, the role views, and
 *  the chat default carry it. `runsFast` marks a seat whose serving route
 *  offers Fast, and an option row's `fast` holds the provider's words and
 *  price. The `fast` command switches the transcript in view. An older peer
 *  drops the choice on a save or rejects the fields.
 *  Version 108: an MCP server row carries `description`, the person's own
 *  text, and `mcp.setDescription` writes it. An older service cannot decode
 *  the mutation, and an older client rejects the field.
 *  Version 109: `config.mutate` writes `showBuild` as a setting of the
 *  account, and a project target no longer takes it. An older peer rejects
 *  the write.
 *  Version 110: the answer to a `browser` attach is the link that lets one
 *  browser into the project list once, in place of `ready`. An older web
 *  command rejects the answer, and an older service gives no link.
 *  Version 111: the evidence of a file change carries `unlistedFiles`, the
 *  changed files past the limit of its call; an omitted diff can have the
 *  reason `call_over_budget`; and an omitted entry can carry `change`, how
 *  its file changed. An older client rejects the fields and the reason.
 *  Version 112: Git AI attribution is no longer unavailable for the reason
 *  `no-repository` or `check-timed-out`. A newer client rejects the reasons
 *  of an older service.
 *  Version 113: session statistics carry `ownRequests`, the usage of the
 *  requests that Flywheel sent by itself, one entry for each kind. An older
 *  client rejects the field, and a newer one requires it.
 *  Version 114: `effort` is absent from an assignment row, a role view, and
 *  the chat default whose model takes no reasoning effort. An older client
 *  rejects the reading.
 *  Version 115: the `copy` command opens the `copy` surface. An older client
 *  cannot open it.
 *  Version 116: the `wait` of a capacity notice can carry `answer`, the HTTP
 *  status and the text with which the providers refused. An older client
 *  rejects the field.
 *  Version 117: the row of a script carries `showsCalls` once a call that it
 *  made has a row. An older client rejects the field, and a newer one would
 *  show a row for every script of an older service.
 *  Version 118: `auth.server.add` and `auth.server.remove` replace the local
 *  forms, and the query is `serverSuggestion`. The add takes `apiKey` and
 *  `profileId` and can answer `needsKey`. An auth row carries `server`, its
 *  entry, in place of `localProviderId`. An older peer rejects the names and
 *  the fields.
 *  Version 119: the configuration view carries `disabledPromptSections`, the
 *  sections of the built-in instructions that are off, a setting mutation
 *  can change it, and the `promptSections` query gives the text that each
 *  switch turns on and off. An older client rejects the view, and an older
 *  runtime rejects the mutation and the query.
 *  Version 120: the module `context-view` answers `context.request`, the
 *  parts of a recorded model request with their sizes, and `context.text`,
 *  one page of a part's text. An older client rejects the module id, and an
 *  older runtime rejects the queries.
 *  Version 121: the `browser` step of a login carries `token` when its field
 *  also takes a login token, and the auth view carries `inputRefusal` when the
 *  runtime refused one and the login still waits. An older client would wait
 *  for an end that does not come.
 *  Version 122: a refused project open can name `open-on-another-system`, and
 *  a `confirm-ended` attach states the person's word that the owners which
 *  that refusal named have ended. An older service rejects the attach, and an
 *  older client shows the refusal without its remedy.
 *  Version 123: the card of a subagent or a workflow that a forked chat copied
 *  carries `copied`. An older client rejects the field.
 *  Version 124: `header` and `headerTabs` are settings of the attached
 *  project, so `config.mutate` writes each with the `project` target only. An
 *  older client names no target, and the runtime rejects its write.
 *  Version 125: the settings topic `Chats & storage` is `Sessions & storage`,
 *  and a session without a title has the title `New session`. An older client
 *  rejects the topic and reads that title as a name.
 *  Version 126: `cloud_agents.start_setup` confirms the project files and
 *  starts unattended setup. An older runtime rejects the request, and an
 *  older client cannot show the setup in progress.
 *  Version 127: the row of a script carries `madeCalls` once the script made
 *  a call, also one that the transcript hides, in place of `showsCalls`. A
 *  peer of another version rejects the field.
 *  Version 128: cloud agents carry the global destination and inherited
 *  placement. Older services reject project opens and global setup requests.
 *  Version 129: script anchors no longer carry `madeCalls`. Older clients
 *  show the script as a row without it. New clients reject the old field.
 *  Version 130: Doctor opens a client surface and reads structured sections
 *  with `doctorReport`. Older peers do not know the surface or the query.
 *  Successful `chat.resume` and `chat.mark_unread` results can carry
 *  `nothingToResume: true` and `notice`, respectively. Older clients miss
 *  these notices.
 *  Version 131: a `feed` attach on the account socket streams every known
 *  project and its listed sessions, and a `forget` attach removes one known
 *  project. A title that is too long for one line of the feed comes in
 *  `chat.title` lines ahead of its chat line, and an older client would show
 *  only the end of that title. A `look` attach reads a project that is open
 *  without using it. A `runtime` or `look` attach can name the project that
 *  the client has open, and a refused one can name `project-moved`,
 *  `project-replaced`, or `project-ended`. A `projects` attach streams every
 *  project with its data, and a `project` attach carries one act on a project.
 *  An older service refuses these attaches. The configuration view carries
 *  `projectData`, `sessionListSide`, the side of the terminal's session list,
 *  and `reduceMotion`, and a setting mutation can change each. An older client
 *  rejects the view, and an older runtime rejects the mutations.
 *  Version 132: the configuration view requires `sessionListPreview`.
 *  An older service omits it and rejects the mutation that sets it.
 *  Version 133: a paired machine accepts sealed project release and open
 *  requests. Account attaches distinguish explicit opens from reconnects.
 *  Version 134: a paired machine serves the session feed and accepts project
 *  removal. Feed rows can carry tool intent, error and resume hints.
 *  Version 135: paired machines support sealed discovery and one-use offers
 *  to open a released project in the other lane of the same computer.
 *  The remote view names the machine for project removal confirmations.
 *  Version 136: account feed rows can carry a project color slot. The account
 *  accepts the color project act and paired machines accept sealed project.color
 *  requests and reply with project.colored.
 *  Version 137: paired machines can stop tracking a project after release.
 *  Only clients that request removal or check it can receive `untracked`.
 *  Version 138: terminals and paired devices can request project offers and
 *  add a project by its offered id. Only the account socket resolves paths.
 *  Version 139: a workflow view that the runtime cannot read answers with
 *  `attemptsStatus` as `failed` and its `reason`, in place of an empty
 *  `unavailable` view. An older client rejects the answer.
 *  Version 140: model options carry `fastProviders` with their own serving
 *  marker, and a capacity wait can name its speed. An older client would
 *  show the full provider list while Fast restricts a request.
 *  Version 141: a tool row carries `endedAs` when a person or the agent ended
 *  the background command that the call launched. An older peer rejects the
 *  field.
 *  Version 142: `linkedFile` reads one piece of a file that a reply links. An
 *  older runtime rejects the query.
 *  Version 143: clients read and control watches and require the project's
 *  default PR stopping condition. Older peers lack those requests and values.
 *  Version 144: Review adds a session cursor, Git reads, comment and checkpoint
 *  mutations, and grouped review comments on chat input. Older peers lack these routes.
 *  Version 145: a module setting in a long topic names its heading, and can carry a
 *  heading rank and search keywords. An older peer sends no heading.
 *  Version 146: `reviewTotalsSnapshot` and its session cursor carry the size of
 *  what Review shows. An older runtime rejects the query.
 *  Version 147: the background row of a subagent that works carries `activeTime`, its active
 *  time so far. An older runtime sends only its start, which counts waits too.
 *  Version 148: a session status counts its working subagents and workflows in
 *  `workingChildCount`, in place of `activeSubagentCount`, and a chat of the account
 *  feed names the control that it offers in `control`, in place of `resumable`. An
 *  older peer rejects the status.
 *  Version 149: `review.finish` names only a snapshot and marks all that it holds. An older
 *  runtime requires the list of files, and a newer one rejects it.
 *  Version 150: the background row of a completed subagent carries `result`, the first line of
 *  what it handed over. An older runtime never sends it.
 *  Version 151: the background index lists only the pull requests that the chat or its delegated
 *  work opened, so a pull request carries no `source`. An older client requires the field.
 *  Version 152: `catchUpSnapshot` and its session cursor carry a session's catch-up, and
 *  `catch-up.dismiss` ends it. An older runtime rejects both.
 */
export const RUNTIME_PROTOCOL_VERSION = 152

const RUNTIME_EVENT_HEARTBEAT_INTERVAL_MS = 5_000

/** How long a client waits without a frame before it treats the lane as dead.
 *  The heartbeat rides the same ordered lane as the data, so on a slow link a
 *  burst of output queued ahead of it delays it by however long that burst
 *  takes to drain; the deadline must outlast any such burst, or a healthy lane
 *  under load reconnects from scratch. A wedged lane is still caught, a minute
 *  later at most. */
const RUNTIME_EVENT_SILENCE_DEADLINE_MS = RUNTIME_EVENT_HEARTBEAT_INTERVAL_MS * 12

export interface RuntimeLivenessPolicy {
  readonly heartbeatIntervalMs: number
  readonly silenceDeadlineMs: number
}

/** The production timing pair. Hosts and clients share it by default; tests
 *  can supply the same relationship at a shorter scale without waiting for a
 *  real minute to prove that recurring heartbeats keep an idle lane alive. */
export const RUNTIME_LIVENESS_POLICY: RuntimeLivenessPolicy = {
  heartbeatIntervalMs: RUNTIME_EVENT_HEARTBEAT_INTERVAL_MS,
  silenceDeadlineMs: RUNTIME_EVENT_SILENCE_DEADLINE_MS,
}

const RECONNECT_BASE_MS = 250
const RECONNECT_MAX_MS = 30_000
export const MAX_RECONNECT_ATTEMPT = 16

/** Exponential backoff with jitter, so several clients recovering from one
 *  runtime restart do not arrive together. The runtime's relay control channel
 *  waits by the same rule, so a relay outage sees one retry shape from both
 *  sides. */
export function reconnectBackoffMs(attempt: number, random: () => number = Math.random): number {
  const grown = Math.min(RECONNECT_BASE_MS * 2 ** attempt, RECONNECT_MAX_MS)
  return grown * (0.5 + random() * 0.5)
}
