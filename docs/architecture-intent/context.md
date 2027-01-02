# Context Architecture Intent

This file states how Flywheel assembles model-visible context, keeps it inspectable, and compacts it.

## ARCH-CONTEXT-001: Every context source has one owner

Everything that enters a model request comes from one owning source, such as a conversation, a workflow context projection, a definition, a package, a project file, memory, the tool surface, or a runtime setting. The owner decides the source's content and contract. Prompt assembly selects and renders sources; it never becomes a second authority for their content.
Not: prompt-specific stores that copy source content for assembly.

## ARCH-CONTEXT-002: One shared assembly path per domain

Every model request goes through its domain's shared context assembly and the request-audit boundary. The active branch is projected deterministically into the runtime's message history. Every resumable caller (chat, subagent, or workflow agent) uses that one assembly path. A provider-side continuation token can shorten a request, but it is never semantic history and never replaces the conversation tree. A local filter or a separate prompt path that changes model-visible context without recording the decision is a second context authority and is forbidden.
Not: An ephemeral conversation cache for child execution.

## ARCH-CONTEXT-003: Hidden authority is forbidden

Hooks, automatic checks, background tasks, and runtime coordination can attach evidence, reject an invalid transition, or produce a recorded notification, but they never change the next prompt invisibly. Anything that becomes model-visible crosses the normal context or conversation boundary with provenance, as a typed fact, a durable conversation entry, or an attributable tool result. Runtime coordination can stage work, but it is not a private prompt channel.

## ARCH-CONTEXT-004: Provenance travels with selection

A selected source carries provenance that identifies what supplied it and which version or content identity was used, so two different files, package revisions, definitions, tool surfaces, facts, or settings stay distinguishable. Bulk prompt content is content-addressed and stored once per project, as system prompt sections and tool surfaces.
Not: storing every full prompt independently, which makes storage grow quadratically with repeated conversation prefixes.

## ARCH-CONTEXT-005: Durability claims match the boundary

A boundary either retains the content it selected, or a source that reproduces it, or reports exactly what it did not retain. A content hash names bytes only when Flywheel retained them; otherwise it is evidence of identity, not of recoverability. An unavailable result that names the gap is an honest outcome and is never replaced by a best-effort reconstruction presented as exact.

Not: treating every boundary as fully reconstructible, because some runners deliberately keep ephemeral working conversations.

## ARCH-CONTEXT-006: Request audit is per provider request

One audit identity covers one provider request, and every retry and provider fallback is a distinct request. Request audit evidence is recorded durably before the request is dispatched. Audit evidence never holds credential-like values or arbitrary provider extension bytes.

## ARCH-CONTEXT-007: Reconstruction is verification

Request reconstruction rebuilds the prompt from the unchanged durable conversation and recorded transformations, and checks the result against the recorded identity. A request that Flywheel sends by itself outside a conversation, such as a session title or a learning review, records the messages that no conversation holds. It also names any conversation entry that it continued from, so it rebuilds the same way. A mismatch is a failed verification. A request recorded without its messages produces an unavailable result that names the gap. A missing source body or conversation entry is an error that names it.

## ARCH-CONTEXT-052: The view of a request reads its record

The view of what a chat sends is the reconstruction of a recorded request, split by the parts that the conversation recorded for its fixed prompt. It never assembles a prompt again. The conversation records the section ids of that prompt with it, and the view takes each section's name and switch from the one section list by that id (ARCH-CONTEXT-051). A prompt that was recorded without section ids shows its parts by label only.
Not: Rendering the current inputs again for display, which can differ from what was sent.

## ARCH-CONTEXT-008: A transport that changes a request states its changes

A transport that changes a request after Flywheel prepared it records each addition by part, kind, and position, without content. It also lists the requests it sent by itself. An unstated addition is marked as not recorded. Text that a provider engine adds to an agent's request becomes system-origin entries in that agent's canonical history. This keeps each provider request inspectable and reproducible. A transport that serves several agents in one process attributes each sent request and each service failure to its agent. It uses the engine's per-request key or the service's request id, never the order of announcement.

## ARCH-CONTEXT-009: Only recorded conversation content is model history

A rendered pane or live output buffer is not model history unless its owning domain records it as such. Display-only entries, cache markers, and retry bookkeeping are not model-visible conversation content. No fabricated assistant tool call or unmatched tool result ever enters provider history. Runtime-originated activity, such as a workflow invocation that the runtime starts, is anchored to an ordinary conversation entry and renders from its own facts only on branches that hold that anchor. A change of its result refreshes the row without a new conversation entry.

## ARCH-CONTEXT-010: Exclusion and transformation are recorded, and no module transforms context

Content withheld from the model, truncated, summarized, compacted, superseded, masked, or lowered across incompatible model contracts carries a recorded decision and reason, not a silent filter. A recorded transformation keeps enough identity that reconstruction replays the same provider-facing history from the unchanged conversation. The agent loop answers a provider's refusal of conversation content by withholding that content, and neither the walk nor the runner retries it. The loop appends one decision entry whose note replaces that content for the model. Every later request applies the decisions its branch holds, and each decision withholds a new part of a finite set.
Not: Failing over to another provider on a content refusal.

## ARCH-CONTEXT-031: Unheld tool registrations lower to neutral context

Each canonical tool call keeps the registration that produced it. Outbound history lowers calls whose registrations the pinned request does not hold into neutral operation context with their recorded results. The durable conversation stays exact, and request evidence records what was lowered.

## ARCH-CONTEXT-011: Tool history stays intact as context grows

No provider request shortens earlier tool calls or results because of their age or the size of the conversation. This applies on resume and after a model switch. Only reconstruction of a historical request applies the masks recorded for that request.
Because: Rewriting earlier tool work can invalidate later reasoning and cached input.

## ARCH-CONTEXT-012: Compaction is a recorded reset

Compaction is a recorded context reset with no summarizer request, and an interrupt withdraws it only before its append is accepted. Only a run that holds the scoped checkpoint authority and tools resets, and no other run truncates its own context in place. Voluntary idle compaction belongs to the chat runtime and resets only after a successful checkpoint write. Its deadline comes only from a minimum cache lifetime that the provider states for the request that served.
Because: A deadline guessed from a model name resets chats whose cache is still present or misses ones that expired.

## ARCH-CONTEXT-013: Working context has distinct owners and lifetimes

Permanent guidance lives in project instructions or its architecture authority, durable cross-session facts live in memory, and current working context lives in each conversation's one typed checkpoint. None of these copies another. Scratch files are disposable staging and never hold working context as an authority.

## ARCH-CONTEXT-014: A checkpoint belongs to its conversation

The checkpoint tools bind to the owning conversation, and no tool input selects another conversation. Every child holds them beside handoff whatever its persona grants, because they belong to the child surface rather than to the parent's grant, and a continuation adds them without rewriting the stored grant. Children report through handoffs.

## ARCH-CONTEXT-016: Large optional context is disclosed progressively

Large references, manuals, documentation, provider notes, package bodies, and the contracts of short-form tools enter context only when the model or a definition selects them. A roster may advertise package triggers in their authors' words within admission limits, and a person cuts its cost by uninstalling packages. Small bounded context, such as a memory snapshot, loads eagerly when that is the simpler measured design. A rule enters the always-loaded instruction kernel only when every turn needs it.
Not: Eagerly injecting every available reference.

## ARCH-CONTEXT-030: Packages reach context only through declared paths

A package reaches context only through declared composition, model loading, or a user command. Its body is never copied into the instruction kernel, a brief, or a persona. Loading renders one canonical package context for the capabilities of the agent that loads it. Loading grants no authority, creates no active-package state, and causes no reinjection. A declaration that names an uninstalled package is a definition error.

## ARCH-CONTEXT-017: Learned context is fallible evidence

User-global and project instructions, memory, and loaded skills are point-in-time evidence, not authority over current code, configuration, external state, or user intent. An agent verifies them before relying on them. The context domain owns their selection, rendering, attribution, exclusion, and inspection; the learning domain owns what they contain and who may change them.

## ARCH-CONTEXT-018: Agents share one stable prompt prefix

Every workflow agent and subagent gets one generic handoff schema and one stable system-prompt tier, and every agent and side call of a chat tree below its root gets byte-identical tools, descriptions and schemas included. An agent's own material, its brief, instructions, context bundle, output contract, and the advertised tools that its grant refuses, goes in its opening user turn on every route, never in the system prompt. A fork does not copy another agent's grant. Material shared by one workflow or session, such as approved parent intent, renders once in the session tier after the stable prefix.
Because: tools come first in a cached request, so a per-agent tool set or system prompt breaks cache reuse across siblings.
Not: narrowing an agent's tool set by persona instead of refusing ungranted calls at execution.

## ARCH-CONTEXT-038: A tree offers rarely used tools in a fixed short form

A tool that a tree's agents rarely call can carry a short form: its name, one line, and an open object schema that states only the name and type of each input. The tree's attendance and the agent's place, at the root or below it, fix once which tools take it. So all requests of the root send the same tool bytes, and so do all agents below it. The full contract, which is the tool's description, guidelines, examples, and schema, reaches the model only through a call to that tool. The tool list never changes during a run.
Because: tools come first in a cached request, so a definition added mid-run resends the whole context uncached, and a model that sees no input type sends a list as text.
Not: mounting a full definition on first use.

## ARCH-CONTEXT-039: The persona catalog follows the dispatch tool's form

The catalog of dispatchable personas is part of the dispatch tool's contract when the tree offers that tool in short form, and renders once in the session tier otherwise.

## ARCH-CONTEXT-033: Prompt text names only capabilities its reader holds

An agent type is an optional capability. Flywheel-owned text that a model reads names an optional capability, or asks for work that only it can do, only in that capability's own text or where a check holds it. Shared text names the goal, such as asking the person or waiting for managed work. A method that needs one capability ships in that capability's definitions. Text that a chat tree shares checks the tree's capture of modules and types. Text for one agent checks the tools it may call. The render matrix proves it with each module off and all off.
Because: guidance about a missing capability makes an agent call refused tools or follow a method that it cannot run.
Not: A separate capability flag kept at each render site.

## ARCH-CONTEXT-034: A narrowed capability is stated in the agent's own turns

When a module that an agent's shared text describes turns off for that agent, its next request carries one recorded, system-origin statement. The statement names the module and says that text about it no longer applies. The conversation history alone decides whether the statement is due, so a resumed, forked, or compacted conversation decides correctly. Recorded turns never change.

## ARCH-CONTEXT-051: One list owns the sections of the built-in instructions

One composed list names every section of Flywheel's built-in instructions, with its id, name, description, and switch, or why it has none. The kernel states its own sections, and each module contributes those of its text. Prompt assembly, Settings, the view of what is sent, and a coverage test read that list, and the test fails on built-in text without a section. Text joins a section through the capability markers that join text to a tool. A chat tree keeps one selection. The setting names only what is off, and a release that renames a section converts it.
Because: A second list of sections drifts from the prompt that is sent.
Not: A switch for text that only supports a tool, which goes away with its tool.

## ARCH-CONTEXT-019: Workflow context flows in one direction

Workflow context is a projection of facts that their writers own, such as handoffs and the live durable artifacts after supersession. Prompt assembly renders this projection and keeps no other workflow context store, and an agent never receives stale durable copies.

## ARCH-CONTEXT-020: A stream agent is a scoped recipient

An agent of a stream receives exactly the shared bundle that its list froze, its own predecessor's handoff, person addenda, and its own item, and never a sibling item. Item records reach workflow scope only through the list's one post-join entry after the join settles, so settlement order never changes what any agent receives. One expansion serves both later agents and the parent. A later agent receives every item result, and the parent's completion message names each result that its size limit leaves out. Each record that a recipient does not see is listed with its reason.

## ARCH-CONTEXT-021: Writer file evidence comes from recorded mutations

File evidence shown for a writer agent comes only from the mutations that its own tool calls and the child sessions those calls launched recorded, never from the working tree's uncommitted state.

## ARCH-CONTEXT-022: Standing modes are stated as recorded turn reminders

A module states a standing mode beside the person's turns as recorded, system-origin statements: one when the mode starts holding, periodic reminders while it holds, and one when it stops. The conversation history alone decides the next statement, so a resumed, forked, or compacted conversation decides correctly, and a disabled module still delivers its stop statement.

Because: guidance read only in the system prompt was not followed reliably against competing rules.

## ARCH-CONTEXT-023: External invocation adaptation is attributable

An external skill package remains the source of its upstream instruction bytes. Flywheel adapts an invocation only at the host boundary, and the adaptation identifies the package revision and keeps the unmodified upstream bytes separate from each host-rendered addition. Reconstruction recovers the source and the invocation separately, and a combined hash never implies that host additions came from upstream.

## ARCH-CONTEXT-024: The project root bounds project instructions

The project root bounds which project instructions are authoritative. When the execution directory is inside the project root, the contained instruction chain from the root to that directory loads. When it is outside, only the project-root chain loads. Loading never walks into an enclosing or unrelated repository.

## ARCH-CONTEXT-025: Instruction sources are selections with identity-checked reads

User-global and project instruction files and their explicit imports are source selections. Selection follows links but keeps the logical path for attribution. Sources deduplicate by canonical target, and nested imports resolve from it. Bytes enter model context only while the opened file matches the authorized identity. A discovered file that is unreadable, not a regular file, not valid UTF-8, or changed during the read is omitted with its logical path and reason. Its labelled section states it is unavailable, and the source never fails the run. One diagnostic reports every omitted import of a load without changing the authored text.
Not: recursive discovery of instruction files and imports.

## ARCH-CONTEXT-032: Project instruction aliases cannot reach account-home content, Flywheel state, or dotenv credentials

A project-scoped instruction source cannot reach, through an alias, account-home content outside the project, Flywheel-owned state, or dotenv credentials.

## ARCH-CONTEXT-026: Request context is assembled once and evidenced before provider I/O

Request admission computes the request-stable prompt and the provider tool definitions once, and each attempt reuses them. Before provider I/O, one immutable prepared-attempt record binds the interaction profile, executable tool registrations, prompt hash, schemas, omissions, models, catalog and pricing provenance, tokenizer, and provider. Neither an adapter nor profile projection can change it after admission.

## ARCH-CONTEXT-027: A compaction reset records its boundary and reopens context in one commit

A compaction entry records its source leaf boundary and the replaced context size and never rewrites earlier messages. Reconstruction continues from it with the later branch entries. The reset opens fresh context in the same commit with one recorded opening message. That message holds the bounded checkpoint, any unattended brief, any bounded text from an enabled module, the save state (saved, not saved, or empty), and recovery instructions. The transcript shows it as the compaction report. While a planned compaction waits for its save, only the checkpoint tools run. A missing or cross-branch source boundary is an invariant violation.

## ARCH-CONTEXT-028: Deliberation persists byte-exact and is never rendered

The durable conversation holds everything needed to rebuild the next request. That includes provider deliberation, byte-exact, with the serving attribution that same-provider replay reads. Deliberation replays only to the access provider, API, and model that produced it. One shared lowering of provider history withholds all other deliberation from the request and records what it withheld in the request evidence. The context estimate applies the same rule. Display projections never render deliberation. Provider blocks marked as user-facing progress keep their signed envelope and go to the request and the display as assistant text.
Because: Provider signatures bind to the original bytes and producing model, a rebuilt context must replay what the live loop held, and a model reads foreign deliberation in assistant text as its own reply.
Not: Stripping or masking provider reasoning at write time, or demoting foreign deliberation to assistant text.

## ARCH-CONTEXT-029: One admission budget bounds context between requests

One context admission budget bounds what enters the next request between requests. Tool results of a batch and subagent results delivered with it draw from the headroom that the next planned save needs. Content that lands below the compaction trigger therefore never pushes the save request past the context window. Reads keep their exemption only inside the fixed share of the window. Each finalized result records the bound in force, so recovery replays the same bound.

## ARCH-CONTEXT-035: A rule has one home in a request

Flywheel-owned text of one request states each rule once. A rule about one tool input lives on that input. A rule about one tool lives in its description, or in its contract when the tree offers it in short form, and a rule across tools lives in the system prompt. The system prompt holds no list or summary of the tools that the request carries. A catalog of what a carried tool can reach, such as skills or Code Mode namespaces, is not such a list. A recorded reminder (ARCH-CONTEXT-022) may repeat a rule at the turn where it applies.
Because: A second copy costs tokens on every request and drifts from the first.
Not: Repeating a rule in each place where a model might look for it.

## ARCH-CONTEXT-036: The compaction plan owner admits an automatic reset by its fresh-context size

The owner of the loop's compaction plan decides whether an automatic reset is due. It compares the context with the first trigger that the fresh context is below: the configured token count, then the window share. Below neither, it plans none, and overflow recovery remains. After a save that the provider blocks, the next automatic reset is at the first trigger above the current context. The fresh-context size is the one that each reset measures and records, measured once more only when a run opens above the trigger. No request repeats the measurement.
Because: A reset that reopens above its trigger plans itself again on every request and never returns to the task.
Not: A retry counter or a cooldown on resets.

## ARCH-CONTEXT-037: Each context measurement records the trigger of the next automatic reset

Each context measurement records the context size at which the compaction plan owner would run the next automatic reset, or zero when none can run. Clients show progress against that recorded trigger. They use the configured count only when a measurement records none.
Because: The trigger depends on the model's window, the fresh-context size, and the run's budget, which no client knows.
Not: A client that computes the trigger from the configured count.

## ARCH-CONTEXT-040: The fewest tools and the least prompting meet each design goal

Flywheel meets each design goal with the fewest tools and the least prompting that achieve it. A new behavior first reuses an existing tool, and a tool's contract can differ by the kind of agent that calls it. A new tool or prompt rule exists only for a goal that no existing one can meet.
Because: each added tool or rule competes for the model's attention, and agents confuse tools whose uses overlap.
Not: a new single-purpose tool for each new behavior.

## ARCH-CONTEXT-041: An effort change inside a conversation is appended

On a model whose route accepts an appended configuration update, a change of reasoning effort inside a conversation is sent as that update after the history. The request-level effort stays the one that opened the conversation, until compaction or a model switch opens a new baseline.
Because: Changing the request-level effort rewrites the cached prefix and drops earlier reasoning.

## ARCH-CONTEXT-042: Turn context is recorded once where it first applies

Context that the runtime adds for a turn is recorded once, as a system-origin entry where it first applies. No request adds context at the tail and removes it again.
Because: Context that moves on each request leaves no cached prefix to reuse and edits the history that follows it.

## ARCH-CONTEXT-043: Context that a provider discards is recorded

When a provider reports that it discarded part of a request's context, such as replayed reasoning, the runtime records the kind, the reason, and the count, without content.
Because: A discarded prefix costs cache and reasoning silently, and only the provider's report shows it.

## ARCH-CONTEXT-044: A conversation's system prompt is fixed between context resets

A conversation's system prompt is rendered when its context opens. It is held, durably, until the next compaction, model switch, or Flywheel version change, or until its tool definitions or the sections that the person turned off change. A later change to an input of the prompt, such as memory, instruction files, or the skill catalog, is appended once as a system-origin entry where it takes effect.
Because: A changed system prompt invalidates the cached history behind it and drops replayed reasoning.
Not: Rendering the prompt again for each turn and relying on cache breakpoints, or appending a note that a switched-off section no longer applies while its text stays in the prompt.

## ARCH-CONTEXT-045: Model guidance states vendor intent in Flywheel's words, except vendor passages meant to be copied

Per-model guidance states the intent of each vendor's model guidance in Flywheel's own words. The one exception is a passage of an OpenAI model prompt that OpenAI asks integrators to copy, such as the GPT-6 passages that its prompting guides cite. Such a passage is copied word for word. A narrow edit removes a capability that Flywheel does not offer or a rule that conflicts with Flywheel's rules, and a replacement ledger records each edit. A drift test compares the copy with the vendored source. A passage that no narrow edit can fit to Flywheel's rules is not copied.
Because: OpenAI tunes those models against its exact wording and reports that a rephrased system prompt steers them less well.
Not: Rephrasing those passages, or copying a vendor prompt whole, which brings in rules that conflict with Flywheel's design.

## ARCH-CONTEXT-046: Project-scope recall reads root chats through the full-text index

Project-scope recall reads the root chats of the session catalog through the conversation full-text index. A date bound becomes an index row bound, because index rows follow store order.
Because: The derived index already holds every chat, and a row bound needs no schema change or rebuild.
Not: Raw SQL over the fact store, which makes internal storage a model contract.

## ARCH-CONTEXT-047: A spilled context file is a derived view

A spilled context file is a derived view of the attempt's recorded context. The worker writes it from recorded facts only, in its agent session's scratch, before the brief commits. It is keyed by section and by the attempt that opened the conversation, and the recorded brief names its path, size, and hash. Every later run, reopen, and reset writes it again only when the rebuilt bytes match that hash; a mismatch keeps the existing file and records a diagnostic. It is never a source of truth, and a missing file is rewritten, not repaired.

## ARCH-CONTEXT-048: One labeler names every image sent

Every provider conversion labels each image that it sends through one labeler, from the image bytes and the source that the producing tool recorded with the image. A producer records a source and never writes an id or a label into text. Pooled tool-result images and Code Mode results therefore carry the same label as an image inside its own result.
Not: A path in each producer's text note.

## ARCH-CONTEXT-049: Root-only tools stay out of the shared tool list

A tool that only the root may call is absent from the tools of every other agent and side call of the tree. Those agents and side calls still get byte-identical tools.
Because: a tool that no reader of the shared list can call costs tokens on every request and invites refused calls.

## ARCH-CONTEXT-050: Code Mode namespaces are a catalog part of the system prompt

The code tool's definition names no namespace, so its bytes do not depend on external servers. The system prompt lists each namespace with one line of text and no tool count. A namespace that is added, removed, or described later reaches an open conversation as an appended entry (ARCH-CONTEXT-044).
Because: tools come first in a cached request, and external servers connect after a conversation opens.

## ARCH-CONTEXT-053: Only Flywheel's reminder tag reaches the model unchanged

Every request writes each recorded runtime reminder in one plain tag form that every provider route delivers unchanged. The shared lowering of provider history marks the same tag as quoted in any other user-role text, and stored history stays as it was. In text that another agent wrote, the tags that name a sender or mark the person's words also read as quoted. The shared agent guidelines tell every agent what the tag and the mark mean. Tool results keep their bytes, because their own role already marks them as data.
Because: A model that is told to trust the tag also obeys a copy of it in pasted text.
Not: Explaining the tag to the model without marking its copies.

## ARCH-CONTEXT-054: Outbound history labels each selectable message from the person

When Flywheel prepares a model request, it adds a sequential number to each selectable message from the person in the active conversation without changing stored entries. Dispatch boundaries resolve the numbers that a launching agent picks against the active conversation window of the calling tool use and attach the exact stored wording. Invalid or out-of-range numbers are refused before publication.
