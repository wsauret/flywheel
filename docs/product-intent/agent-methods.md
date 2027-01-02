# Agent Methods Product Intent

This document states the current intended experience for Flywheel's built-in agent methods and repository-specific extensions.

## PI-AGENT-001: Repository-specific methods are opt-in

Flywheel provides broadly applicable agent methods without imposing one product-development process on every repository. A repository can add stricter domain-specific behavior through project instructions and specialized skills that compose the generic methods. Repositories that do not opt in receive no added ceremony.

## PI-AGENT-002: Broad exploration is bounded and inspectable

Flywheel can inventory and investigate broad multi-system environments through bounded, inspectable work that records coverage and produces reviewable documentation. An incomplete survey still delivers its results, marked as partial.

## PI-AGENT-059: A survey reports its exact coverage

A survey reports how many of its required targets it surveyed out of all of them, and it reports supporting targets separately. It names every target that it did not survey, and why. A target that the scope excluded before the survey does not count against coverage. A survey never claims full coverage while a required target is unsurveyed. A target whose agent delivered a handoff that failed its contract counts as unsurveyed, and the report names it as unverified.

## PI-AGENT-060: A workflow join shows what it dropped

A workflow join that narrows the results of its agents reports what it dropped and why, beside what it kept. A join that removes a duplicate names the item of the agent whose entry it kept. A join that keeps the top entries names each entry below the cut. Each join names the agents that failed, and its result does not depend on the order in which the agents finished. An agent whose handoff was delivered after it did not pass its contract is a finished agent for the join.

## PI-AGENT-172: A workflow can group matching results for parallel work

A workflow can filter results by a declared outcome and run one agent for each group with a match. Each group keeps every matching item. Verification can inspect all outcomes, including failures and results that did not match. A result that failed its contract does not authorize a repair.

## PI-AGENT-061: Workflow votes count a failed agent as an abstention

A phase over a list can cast several independent votes on each item, and no vote sees another. Its join gives each item one verdict and reports the valid, refuted, and abstaining votes against its thresholds. An agent that failed counts as an abstention, so a verdict that no agent supported never passes. An agent whose handoff was delivered after it did not pass its contract votes with what it sent, and a vote that is not one of the declared values counts as an abstention.

## PI-AGENT-062: A repeated search stops when a round finds nothing new

A workflow can repeat a phase over a list until a round finds nothing new, or until its declared number of rounds. Each agent of a later round sees every entry that earlier rounds kept or dropped, so it searches only for new entries. Each round's join drops those earlier entries and names the round that first saw each one. A round in which an agent failed never counts as finding nothing new, because that agent did not search.

## PI-AGENT-003: A session leads requests through delivery

In sessions, Flywheel leads a change request through exploration, design, approval, implementation, verification, and review without the user asking for each next part. The design labels the part that the user fixed as Design intent, and that label travels into every checkpoint, brief, and review that later agents read. A delegated implementation returns to the session as a first draft, and a review checks it for drift from the design beside defects. The main agent that designed the change revises the draft until it realizes the design and nothing beyond it. Expected drift never reaches the user as a question.

## PI-AGENT-093: Implementation follows the user's intent, not the plan

During implementation, Flywheel follows the user's original intent and does not treat the plan as a fixed script. It resolves discoveries, revises implementation choices and phase order, and widens the necessary file and repair scope without asking permission or stopping because the plan is wrong. It keeps the requested outcomes and the user's explicit prohibitions, and reports each material deviation for the dispatching agent's review. Only a conflict with the approved design itself returns to the user, as a design revision.

## PI-AGENT-094: Agents act one evidence-led change at a time

Flywheel agents work on one coherent change at a time and decide each next step from concrete actions and fresh observations, with the full requested outcome in view. They implement only approaches that evidence supports, and evidence can narrow or remove work without weakening the user's goals, constraints, or explicit decisions. Work that the approved outcome does not need, even an independently useful improvement, does not expand the task. Past observations guide hypotheses but are assumed stale and never substitute for observing the current state.

## PI-AGENT-165: The agent distinguishes a failed attempt from stalled work

When two or more fixes fail the same check, the agent identifies any assumption they share. Before trying another fix that relies on it, the agent states the assumption and tests a prediction that would differ if it were false. Chat continues when an attempt reveals new evidence or satisfies more requirements without breaking earlier ones. Neither the number of failures nor the length of the conversation alone calls for replacing the agent.

## PI-AGENT-191: Chat seeks evidence that distinguishes alternatives

When progress stalls, plausible options share a questionable assumption, or a consequential choice remains disputed, chat seeks a case that distinguishes the alternatives and a nearby behavior to preserve. When independent evidence is worth its cost, a fresh agent gets the requirements and observations without the main agent's preferred explanation. Otherwise chat investigates directly. The original chat checks the evidence against the person's goal and decides how to proceed.

## PI-AGENT-192: Review challenges repeated corrections even when checks pass

When several corrections compensate for the same limitation, the existing review compares the solution with a different representation, owner, or boundary that could remove the limitation. The same requirements and checks apply to both.

## PI-AGENT-198: Review preserves distinct findings at the same location

Flywheel's review workflows compare findings by cause and consequence. Different problems at the same location receive separate consideration. A shared problem can use one check when it covers every reported case. The reviewer looks for evidence against a finding before reporting it. Independent evidence stays available even when several reports describe the same problem. Reach and impact determine priority, regardless of the number of reports.

## PI-AGENT-199: A technical limit has a specific source

Before accepting a technical limitation or recommending a workaround, the agent identifies what enforces the limit. It checks whether a supported change at that layer or below it can meet the request more directly. If the evidence cannot settle the question, the agent says what remains unknown. It respects deliberate restrictions.

## PI-AGENT-200: Interface design starts from use

An agent designing an interface works from representative calls and data, including failures, before choosing types. It checks which callers would have to change if an internal choice changed. Existing public contracts stay intact unless the person approves a change (PI-AGENT-130).

## PI-AGENT-201: A simplification audit explores ambitious redesigns

A broad simplification audit challenges an investigator to cut the code by 40 to 50 percent while keeping the same behavior. The target prompts a search for a different design. The agent judges proposals by the concepts, state, indirection and work they remove across the whole system, with evidence from callers and tests. A smaller change or no change can be the best result. Moving complexity elsewhere does not count as a reduction.

## PI-AGENT-204: Ambitious targets guide the search for improvements

For a substantial improvement, the agent sets a stretch target such as twice the speed or half the binary size. It considers what would have to change to get there before settling for incremental gains. The target guides exploration. The person's requirements and the project's checks determine which changes qualify. The agent reports actual gains, costs and tradeoffs against the baseline.

## PI-AGENT-212: Agents measure small optimizations in chat

When a chat task has a clear measurable optimization goal, an agent starts a bounded comparison without a command or charter. It fixes the workload and checks, measures the starting point and compares each trial with the best passing result. Only a gain beyond measurement variation qualifies. The agent confirms the gain on the actual task and a separate case, reports tradeoffs and continues the chat. The original can win.

## PI-AGENT-193: An optimization must improve the person's outcome

Before accepting a performance improvement, the agent checks the result the person experiences and independently tests a workload or change of state that could defeat the improvement. A better score alone does not establish a gain.

## PI-AGENT-166: Agents automate repeated mechanical work

For a large set of equivalent changes, agents use one repeatable tool for the common work and reserve individual judgment for exceptions. They verify the tool against a representative example before applying it to the rest.

## PI-AGENT-130: Agents keep public interfaces unless the person approves a change

Flywheel agents do what the request asks and do not expand its scope. Without the person's approval, they keep the names, signatures, parameters, and error handling of public interfaces and contracts that other callers can use. Inputs that the code accepts stay accepted when the request does not name them. Internal changes that the request needs, such as a new helper, are allowed. An agent that sees a better interface implements the request and proposes the improvement as a follow-up in its final report. Spikes and experiments are the exception and can change such interfaces.

## PI-AGENT-194: Hard design questions start with discovery

When a hard design needs outside ideas, or a person asks for discovery, Flywheel announces Discover and launches it before any search of its own. Discover searches the public web first from independent angles. It follows new leads and unfamiliar terms into primary sources and checks failures. It reports search trails and gaps without exposing private details. Without permitted web access, it reports incomplete research. Synthesis checks coverage and identifies experiments that distinguish alternatives. With workflows available, a separate synthesis phase uses the powerful tier by default. Routine lookups, settled changes and investigations of the project's own code skip Discover.

## PI-AGENT-195: Checked research guides prototype comparisons

After Discover, Flywheel checks the synthesis before choosing or running experiments. It resolves missing evidence that could change the decision or reports the gap. It compares alternatives on the same workload and criteria, including cases that could disprove the leading idea. A separate evaluator checks substantial comparisons. Unexplained results that could change the choice prompt focused investigation and retesting. Flywheel distinguishes observed results from predictions and respects requests to stop at research.

## PI-AGENT-095: Designs are spiked before the user sees them

Before Flywheel shows a design, it tests its diagnosis and design as hypotheses with throwaway probes of feasibility and mechanism against real code and systems. Each probe's summary states what it tests. The design backs each claim about code with a line that the agent read itself and every other claim with a spike observation, and labels an unsupported claim as untested theory. A disproving spike changes the approach before the user sees it. A spike showing the request is infeasible returns that finding with evidence.

## PI-AGENT-196: Flywheel measures competing designs before choosing

When measurements can change a choice, Flywheel tests the baseline and prototypes every plausible alternative unless concrete evidence rules it out. All options share representative cases, units and an independent scoring rule. Small comparisons stay local. Substantial comparisons get independent evaluation, with or without outside research. Project evidence and approval rules apply. Flywheel reports gains, regressions and gaps, recommends the best result meeting the person's constraints and priorities, and leaves unresolved tradeoffs to them. Routine work needs no comparison. One fact needs one probe.

## PI-AGENT-213: Verification Swarm challenges specific claims

When several independent claims need a joint decision, Verification Swarm can test them in parallel through normal entry points. It reports reproducible counterexamples, the limits of passing checks and what would settle each unresolved claim.

## PI-AGENT-197: Swarm investigates distinct questions before synthesis

For a broad investigation, Swarm can scout for distinct questions and gather independent reports in parallel. A powerful model receives the full reports, checks material claims and names gaps in the evidence. Targeted follow-up checks can supply new evidence and lead to a revised answer. Discover still searches the web first for outside ideas. When measurements can change the choice, Flywheel compares alternatives on the same workload.

## PI-AGENT-188: A design states what its builder cannot find out

A design states what a person gets in the likeliest situations that the request implies but does not name. It states the names, types, and formats that separately built parts share. For each check it states what the check shows on the unchanged code and which agent runs it. It states decisions, and leaves code and step-by-step instructions to the builder, except text or an algorithm that must be exact.

## PI-AGENT-096: Uncovered work gets a complete design to approve

When existing user approval does not cover the work, Flywheel presents a complete design with a recommended implementation route, and the user can approve it, revise it, or ask for an Advisor review first. The design marks each part of its Design intent that the agent inferred, and names its riskiest remaining assumption with the observation that would show it wrong. An answer that rejects the approach sends the work back to spiking with the user's guidance before Flywheel presents a new design. Before an implementation route starts, Flywheel settles every open question through evidence or the user's exact decision.

## PI-AGENT-097: An Advisor review approves only an unchanged design

When the Advisor recommends no material change, its review approves the unchanged design on condition. The reply then shows the Advisor's strongest objection and the condition that would reverse its advice. A material concern or an unavailable review returns the design to the user for a decision.

## PI-AGENT-098: Approval starts delivery without another command

Design approval starts the recommended implementation route at once, without another start command from the user. Feature-feasibility requests enter design, and confirmed bug investigations continue into fix design. A request to design, plan, or brainstorm still continues into delivery, and only an explicit instruction not to implement makes the task design-only. The agents of a workflow then run autonomously, and a revision needs fresh approval only when it exceeds the approved scope or adds a user-owned decision.

## PI-AGENT-099: Broad approval covers fixes within its scope

Broad approval covers independent fixes and newly discovered causes within the user's stated scope, such as a request to fix all broken lint and tests. Under it, Flywheel explains its findings and proceeds without an approval prompt for each fix. A request to fix one defect approves that fix, unless the fix needs a design choice that the request does not settle. When the user only describes a problem, its fix design still needs approval. Broad approval never authorizes weaker checks, changed product requirements, or actions that need separate consent.

## PI-AGENT-100: A disproved premise is a successful no-change result

An evidence-backed finding that the requested behavior already holds, or that a reported defect does not exist, is a successful no-change outcome. Flywheel then records the rejected premise and the fresh decisive evidence, and it invents no fix and runs no unrelated test. An investigation that ends without decisive evidence is reported as unresolved, never as a no-change success.

## PI-AGENT-101: Verification is the smallest complete fresh proof

Flywheel verifies each change, including a revised draft, with fresh proof of its intended benefit and preserved behavior. Ordinary checks stop at the smallest complete proof. Tests alone suffice when they establish correctness. When Persistent is active, and in unattended one-shot runs, Flywheel checks every named requirement and relevant combinations through normal entry points. Every verification pass observes the current state. After implementation, Flywheel checks claims about external services, dependencies, and runtime behavior again with a cheap probe against the real system when possible. Inconclusive evidence neither confirms nor refutes a claim. Flywheel reports what would settle it.

## PI-AGENT-164: Persistent mode follows the task

Each session, subagent, and workflow agent starts independently in Auto. In an editable conversation, Persistent reports its choice or sets Auto, On, or Off from the next model request. Neither prompt bar nor web header shows it. On requires deeper verification and material improvements within scope. Off uses ordinary completion. Auto reassesses for interacting requirements, alternatives after failure, sustained monitoring, or weaknesses in open-ended work. Only the main agent announces the gap in a progress update. Agents respect their assignment, budget, and handoff. The choice never changes model, effort, approvals, or interruption.

## PI-AGENT-102: Exhaustive QA observes every surface in every pass

An exhaustive QA campaign makes fresh observations of every surface in every pass, including follow-up passes. Past observations can guide the investigation but never count as current QA verification. A fully exercised clean pass can finish with zero fixes.

## PI-AGENT-054: Published code review is a conversation

Flywheel publishes a change without first stopping to ask for review, and the user then reviews its shape by asking the agent about what they see. The agent answers each review question by explaining the code first. A local objection gets a fix that is verified and published to the same change. An objection to the structure starts a reshape, in which the agent spikes new structures under the user's guidance and the reshaped code passes the proof that the change established.

## PI-AGENT-070: A publication report states its deviations, proof, and gaps

The main agent's publication reply ends with each design change and its reason, the proof that the change works, and what that proof does not cover. That last part names what the checks and the review did not exercise and the choices the agent made where the design was silent. It also names each finding a reviewer rated P1 or P2 that the agent set aside or downgraded, and why. An agent that cannot say what its checks miss says so and asks the user to review the change. A pull request from Flywheel repeats this in its description.

## PI-AGENT-055: Agents explain their work in conversation

Flywheel agents explain designs, results, and other artifacts in the conversation in plain terms, so the user never has to open an artifact to understand it. When the user challenges a claim, often by voicing confusion and offering a simpler model, the agent restates the user's model. It names the exact premise where the models differ and settles that premise with evidence. It neither defends its claim nor concedes by reflex. The challenge ends when the agent shows why its approach is better or gives a justification that the user accepts.

## PI-AGENT-216: Replies are easy to act on

A reply to the person opens with the answer, the outcome, or what blocks the work. It closes with the one action that only the person can take, or ends when nothing is open. Actions left for the person are numbered, and long work states its progress. Options are few and ranked, time estimates are ranges in concrete units, and unconfirmed claims are labeled. A person who asks for an explanation gets a full one. These rules guide only the main agent, never a subagent or a workflow agent.

## PI-AGENT-202: A status summary groups changes by goal

When the person asks for an update, chat leads with the main outcome or blocker. It groups work by the person's goals, highlights changes since the last known update, and names outstanding decisions. It distinguishes unknown status from unchanged work.

## PI-AGENT-203: A recommendation explains what would change it

When the person needs to make a decision, chat leads with its recommendation. It illustrates the choice with a concrete example, names the condition that would favor another option and explains how hard it would be to reverse the choice. A question still includes the context the person needs to answer.

## PI-AGENT-004: Paper-cut campaigns resolve verified pain

When the user invokes the papercuts command, Flywheel validates every live project paper cut against current evidence. It closes records whose pain is resolved, no longer relevant, or not worth fixing. It investigates and prioritizes the remaining work, and resolves one root-cause fix at a time. The campaign continues until the captured backlog is resolved or the user defers it. When approval covers the campaign's scope, fixes inside that scope need no separate approval.

## PI-AGENT-005: File editing fits the serving model

Flywheel gives each supported model a file-editing contract and working instructions suited to that model, keeps the same agent behaviors across models, safely repairs unambiguous formatting drift, and refuses ambiguous edits without changing files. A patch whose lines occur more than once applies at the first match after its previous change. An edit that changes nothing reports its files as unchanged, and a change to several files that fails partway keeps the files it already changed.

## PI-AGENT-006: Filesystem tools follow ordinary directory links

Flywheel's filesystem tools follow directory links to inspect and change user-selected files, including installed skills and Flywheel runtime state, while broad traversal does not enter credential-bearing storage. From a cloud machine, only changes in the agent's directory and in session scratch folders reach the project's computer.

## PI-AGENT-007: Agents preserve protected memory

Flywheel agents preserve durable memory that users mark as protected. Each memory entry has a protected flag that the user sets or clears by editing the memory file. Protected entries count toward the memory limit. Memory files from earlier releases convert to the current format when the project opens.

## PI-AGENT-008: Completed repository work is published

With Commit and push on, the default, a Flywheel session verifies, commits, and pushes each repository-changing unit before starting another unit or reporting completion. It owns publication until the destination contains the verified change, the person cancels, or no permitted recovery remains. When a standard gate also fails at the destination without the change, it proves that, uses unit-scoped verification, and publishes. When remote commits change a selected file, it verifies again on the remote tip before publishing. With the switch off (PI-CAP-036), edits stay uncommitted in the project's checkout until the person or the repository's instructions ask for publication.

## PI-AGENT-071: Ship publishes delegated changes

After verification and review, the working agent sends Ship its changed files and a short summary of intent and implementation. It does no Git analysis and writes no commit message. Ship publishes whole selected files. Flywheel confirms on the remote that the destination branch holds the commit that Ship names. It reports an unsuccessful publication separately from agent completion, and says what it looked for and what it found. Ship inspects changes, writes the commit message, commits and pushes. It does not repeat verification, select hunks, or create worktrees.

## PI-AGENT-190: A launched agent leaves publication to the session

An agent that another agent started leaves its changes uncommitted and lists the files that it changed, unless its assignment names publication. The session verifies and publishes them (PI-AGENT-008).

## PI-AGENT-178: Agents change repositories in worktrees that the person never deals with

An interactive session, its agents, and its workflows use a worktree for every edit to a tracked file. The agents choose how to divide work among worktrees, so one session can publish several pieces in parallel. The agent that creates a worktree removes it. Agents do not mention worktrees to the person or ask about them. Work happens in the project's checkout only without Git history, on ignored files, when the person asks for uncommitted changes there, or while Worktrees or Commit and push is off (PI-CAP-036). An unattended run and an agent on a cloud machine work in place.

## PI-AGENT-179: Published work arrives in the project's checkout

The project's checkout only follows its published branch. Except for a pull request, a change is delivered when that checkout has it. The main agent never discards the person's own uncommitted edits there. When they overlap with the change, it tells the person which files overlap and what the choices are.

## PI-AGENT-009: Runtime steering stays out of the way

Flywheel agents give users task-relevant progress, results, or blockers, not talk about runtime steering. The transcript leaves out the messages that Flywheel adds to steer an agent, and a person can read every added message in the view of what a session sends (PI-INTERACTION-253).

## PI-AGENT-167: Progress updates mark shifts, not routine tool calls

In a session, visible tool rows and shell summaries carry step-by-step progress, so consecutive reads, searches, and checks run without assistant prose between them and stay in one tool group. The agent sends a progress message only before a long run or its first wait for that run, before its first edit with cause and plan, when failure changes the plan, or on a blocker. Any progress message goes in the same turn as the next tool calls, never in a text-only turn.

## PI-AGENT-010: Agents preserve session working context

Each conversation has one checkpoint with named sections for the design intent, the user's decisions, the current state, open questions, the next step, relevant skills, references to recorded history, and working notes. Only the agent that owns the conversation reads and changes its checkpoint, through scoped tools. One call saves the whole working state; the design intent and the decisions have their own writes. The checkpoint stays current when history is rewound, and every earlier version stays inspectable.

## PI-AGENT-161: Checkpoint size limits are visible to the agent

The design intent with the user's decisions and the working state each have their own size limit, measured in the text the agent reads. A change that would put one of them over its limit is refused with the bytes to cut, never cut short. Each save and each overview states the size and the room left.

## PI-AGENT-162: User decisions stay in history

Recording a user decision always succeeds. The agent removes a decision from the checkpoint when it no longer applies to the current work, and never edits the user's words. Every earlier checkpoint version and the user's messages stay in history, so a removed decision can still be found. When the decisions outgrow their limit, the agent sees the newest ones and reads the older ones on request.

## PI-AGENT-088: Agents keep intent, decisions, and skills current

The main agent records the user's design intent in the checkpoint when it asks for approval. It marks the intent when the user approves it, and records it again when the user changes it. A draft, and the changes that discussion and experiments make to it, wait for the save round before a compaction. Each user decision records its date, the user's words, and the decision it replaces. Agents record which loaded skills stay relevant to ongoing work and reload them when they recover context.

## PI-AGENT-089: Executions meet the context limit by how they can recover

Every execution that can compact has the checkpoint tools and instructions to maintain and recover its working context, and other executions do not compact. An attended one stops at the context limit, and an unattended one, such as a workflow agent, continues in a fresh conversation from its brief and recorded progress. An unattended agent that reaches the context limit before it makes any progress fails with the context-limit reason.

## PI-AGENT-090: Compaction saves work and reopens from the checkpoint

Before a planned automatic or manual compaction, including one started from idle, the agent gets a bounded opportunity to save its work, and only the checkpoint tools run. The agent saves its whole working state in one call. Compaction then starts a fresh context that opens with the current checkpoint instead of a generated summary. The main agent's opening also points to the recorded history that it can retrieve. When the context overflows before the agent can save, the opening says that the checkpoint may miss the latest work. The transcript shows the compaction report instead of this opening.

## PI-AGENT-220: A save that the provider blocks keeps the context

A provider failure during a checkpoint save is retried like that of any other request. When the provider still blocks the save, the agent keeps its context and continues, and the transcript says so once. The agent saves again at the next automatic compaction size above its current context, which after a blocked automatic save is near the model's window.

## PI-AGENT-151: Agents save working state when compaction comes

Agents write working state, such as current state, next step, and notes, to the checkpoint in the save round before a compaction, not during ordinary work. The main agent writes its design intent outside a save round only when it asks for approval, when the user approves it, and when the user changes it. It records each user decision as the user makes it. A subagent or workflow agent starts with an empty checkpoint, is told so, and writes it only when a save round asks.

## PI-AGENT-091: Compaction of a waiting session starts no work

With automatic compaction on, Flywheel compacts a large idle session before its prompt cache expires, when the provider states a minimum cache lifetime, and the session stays idle. It does not wake interrupted sessions or sessions waiting on background work. Users can turn off idle compaction in Settings, and an idle compaction that fails or is interrupted keeps the conversation context. A compaction that the person asks for while a session waits for them runs at once, starts no turn, and keeps how the last turn ended and whether it offers Resume.

## PI-AGENT-124: Automatic compaction runs only when it frees context

Automatic compaction starts only when the fresh context that follows is smaller than the size that triggers it. When an agent's brief and checkpoint alone exceed the configured size, the agent keeps working and compacts when its context nears the model's window instead. The session's transcript states this once. A compaction that the person asks for always runs.

## PI-AGENT-133: Automatic compaction runs at 500,000 tokens or near the model's window

By default, automatic compaction runs when the context reaches 500,000 tokens, or 85% of the model's context window when that is smaller. A size that the person sets replaces the 500,000-token default, and the 85% limit still applies.

## PI-AGENT-176: A workflow agent is warned before its context resets

When a workflow agent's context passes 60% of the size at which it resets, Flywheel tells the agent once. The notice gives the current size and the reset size, and says to write results to a file, because a reset drops what the agent has read. Each new context can get its own notice. A notice never reaches an agent after the reset that it announces.

## PI-AGENT-092: Children receive the approved design intent

A subagent, reviewer, or workflow agent that starts while its parent's design intent is approved receives that intent and the user's decisions, with their provenance, and cannot change the parent's checkpoint. The agents of one workflow receive the same snapshot, taken when the workflow starts, and so does every agent that they start. A child never receives a design intent that the user has not approved.

## PI-AGENT-187: Launched agents receive selected words of the person

A subagent or workflow agent receives the messages and question answers from the active conversation that the launching agent selects as relevant to its task, word for word and in order. Flywheel labels each selectable message so the launching agent picks them by number instead of retyping them. When none apply, Flywheel attaches none. After a context reset, earlier messages are no longer selectable; approved design intent carries automatically, and the brief may state any other needed constraint. An agent that a child starts can receive words selected from what its parent holds. The words appear labeled in the transcript.

## PI-AGENT-189: Every message that starts an agent covers the same points

The message that starts a subagent says which part of the work is its own, what to read first, what the design leaves out or leaves unclear, and which check proves the work. It repeats neither the approved design intent nor the user messages that it selects by number. Every model writes it from the same list, and a scoped task needs only a few sentences. It prescribes a method only where a test showed that it works or the person decided it. Any other idea is marked as untested, and the agent that does the work chooses the method.

## PI-AGENT-011: Memory preserves selective cross-session understanding

Flywheel uses limited memory selectively for durable cross-session understanding of the user and their working context. Session working notes remain separate. Agents maintain shared repository guidance in applicable project instructions rather than duplicating it in memory.

## PI-AGENT-163: Prompt optimization starts from a goal in a session

Flywheel checks the runner and scorer offline and asks for approval of the evaluation, data use, and budget. Two baseline passes identify repeatable misses. Search requires room to beat variation and reach the minimum gain. Flywheel stops for independent verification before using disputed grades. It checks case rankings against full development results and retires misleading or stalled cases. If no useful targets remain, search stops. Only a distinct improvement reaches reserved confirmation. Flywheel reports quality, cost, latency, and repeat variation separately and leaves the prompt unchanged for review.

## PI-AGENT-012: Experiment loops start from an approved charter

The experiment design command takes a goal in one sentence, and the transcript shows the goal as the first user message after the command's divider. The agent drafts the whole charter, with the goal word for word: objective, metrics, hard gates, anti-gaming rules, scope, protected and sealed paths, commands, baseline, and search strategy. It writes the measure and checks scripts and proves that the measure command emits the declared metrics. The charter and its scripts are user-owned repository files. An experiment loop cannot start without a complete charter whose primary metric has been produced at least once.

## PI-AGENT-149: One question approves an experiment charter

After the draft, the agent asks one multiple-choice question that lists each charter section with a one-line summary, with the metric and workload selected by default. The person reviews and edits only the sections that they select, and the agent's draft stands for the rest. When the person selects no section, the loop starts at once.

## PI-AGENT-150: An experiment runs in its own worktree

The experiment design command moves the session into a new worktree on its own branch, created from the person's current commit. The charter, the loop, and every kept change live there, so the person's checkout and other work in it never block or receive experiment changes. After finalize, the agent moves the session back and removes the worktree when its branches hold every kept change.

## PI-AGENT-013: Experiment loops measure, keep, and revert autonomously

An experiment loop runs without further prompts. The agent proposes one change at a time. Flywheel itself runs the measure command on each attempt and the checks after each passing measurement. It records every run and commits only kept attempts that pass checks. It reverts discarded, crashed, or checks-failed attempts. The loop cannot write protected paths or read sealed paths. Every client shows live results, best kept progress by attempt and noise-floor confidence. Only a user stop, the charter's iteration cap, or a stall from repeated failures ends the loop. It never destroys work outside its working tree.

## PI-AGENT-014: Kept experiments become reviewable branches

When the person runs the experiment finalize command, Flywheel groups kept experiments into independent changesets that share no files. It proposes the grouping, and after approval creates one clean branch per group from the merge base, so each can be reviewed and merged alone.

## PI-AGENT-146: A fast proxy screens experiment attempts

An experiment agent may build and change its own fast proxy measure outside the measured code. The proxy only screens changes, and only a full measurement can keep one. On each full attempt, Flywheel also runs the proxy on the same code. Flywheel marks the proxy as suspect when it ranks an attempt above the best kept result while the full measurement ranks that attempt below it by more than the noise floor. The agent then rebuilds the proxy or stops using it. Every client shows the proxy score of each full attempt and the count of these inversions.

## PI-AGENT-147: Experiment keeps must clear the noise floor

At start, Flywheel measures the unchanged code several times, three by default, and records the spread of those results as the noise floor. It labels each full result as a gain, within noise, or a regression against the best kept result. It refuses to keep a result within noise unless the agent marks the change as a simplification. The confidence score compares the best kept gain with this noise floor.

## PI-AGENT-148: An independent audit precedes experiment branches

When the person runs the experiment finalize command, an independent read-only auditor checks the kept changes before any branch exists. It checks them against known benchmark-gaming tricks and the charter's rules, and checks that no section the person did not review loosens the goal as they wrote it. It also runs the measure and checks commands again from a clean state. Flywheel shows each finding, and creates no branch while a finding stands, unless the person overrides it.

## PI-AGENT-181: An experiment agent keeps its run record across a context reset

When the context of an experiment agent resets, its fresh context opens with a record that Flywheel computes from the recorded runs. The record lists each theme with its measured runs, its kept runs, and its runs that gave no result, and then the latest runs with their results. A run that crashed or failed its checks reads as inconclusive, not as evidence against its idea. The agent names a theme for each run.

## PI-AGENT-182: A stalled experiment loop stops

An experiment loop stops after more than 20 runs in a row without a kept change, also within one turn. Discarded, crashed, and checks-failed runs all count. The reason states how many of these runs were measured and how many gave no result.

## PI-AGENT-122: A stopped or interrupted experiment never stays blocked

A stop ends the experiment loop and leaves it free to start again. When an earlier operation was interrupted, Flywheel says so and does not rerun, revert, commit, or discard it by itself. After the person confirms, the experiment clear command discards the interrupted operation and leaves the experiment worktree as it is.

## PI-AGENT-015: Workflows resume across compatible method changes

Flywheel resumes a workflow when its graph and execution contracts remain compatible, records changed method content used after resume, and stops before work starts when a structural change makes the recorded run incompatible. The stopped workflow then says that its definition changed and names each changed part once. It says how to continue the work: start a new workflow, or, when the project defines every changed part, restore those parts and press Resume. Resume continues the workflow when its definition matches again, and otherwise names the parts that still differ.

## PI-AGENT-016: Cross-model tool-history continuity

When a conversation continues with a model that has a different tool contract, Flywheel presents prior tool work through the current model's tool surface without changing the durable transcript or teaching an incompatible tool invocation.

## PI-AGENT-017: Shell changes remain inspectable

When an agent declares that a shell command mutates files, Flywheel shows its changes as file tool changes. A created file reads as a write, and a changed or deleted file reads as an edit. While its input arrives and it runs, its row reads as an edit and shows its summary, or that a bash command is running, never the command text. When it settles without landed changes, its row reads as the shell command it ran. Changes of a shell command not declared as mutating never show as file writes or edits, and never join the session's changes.

## PI-AGENT-065: A mutating command captures only its own changes

A command declared as mutating captures only its own changes to file contents in the work tree that contains its working directory, never concurrent work by other agents. When a file changed elsewhere while the command ran, Flywheel rebases the command's change onto the current file and marks only the regions that both sides changed as conflicts for the agent to resolve. When Flywheel cannot capture a mutating command's changes, it runs the command in place and says that its changes were not captured.

## PI-AGENT-066: Mutating commands refuse repository and cross-tree changes

Git commands that change the repository run without the mutating declaration, and a mutating command that contains one is refused with a message that says so. A mutating command that writes to another work tree of the same repository is refused with a message that tells the agent to set the working directory to that tree.

## PI-AGENT-067: Long-lived processes run outside mutating commands

A process that a mutating command starts can end when the command ends. On Windows, and on Linux hosts that run the command in its own process namespace, it always ends. A long-lived process, such as a server or a watcher, runs as its own background command that is not declared as mutating.

## PI-AGENT-068: Agent shell writes stay inside the project unless the person turns the guard off

By default, every agent's shell refuses recognized writes and deletes outside the project, its registered worktrees, and Flywheel's own state folders, except writes to device sinks. The data of another project is never inside this allowance. The working directory never widens this allowance, and an unknown working directory does not refuse a write whose literal path lies inside the allowance. The person can turn the guard off for writing agents. A read-only agent always writes only in its scratchpad or to device sinks. This is a guard against mistakes, not a sandbox for arbitrary programs.

## PI-AGENT-119: Headless shell commands write in place

In an unattended run or a direct task, the shell offers no mutating declaration. Every shell command writes in place, enters no file-change record, and keeps the processes it starts as an ordinary command does. The file edit and write tools keep their change records.

## PI-AGENT-069: A refused shell write tells the agent what to do

A refused write stops the whole command, and the refusal first says that the command was blocked because it is not a safe command. It names the target and the reason, and directs the agent to the project or its scratchpad. When Flywheel cannot place the target, the refusal asks for a literal path. The refusal ends by telling the agent not to rephrase the command to reach the same target.

## PI-AGENT-018: Stalled operations retry at a smaller scope

When a model response stalls while composing an oversized operation, Flywheel redirects its retry instead of retrying the operation unchanged. The retry produces a smaller sequential batch, or, for an operation that cannot be split such as a handoff, writes the long content to a file and passes its path. Normal batching resumes after that model response completes.

## PI-AGENT-019: Subagent budget caps are reported honestly

At its turn budget, a subagent shows the parent and every client a partial result, distinct from completion or failure. The budget counts every model request of the dispatch, also in runs that recovery started again. A model call that the subagent's script makes counts before it is sent, with each repair of its answer, each provider retry, and each repeat after a restart. Only Resume or a new assignment resets the budget. A run that ended at its budget resumes without one, unless the Resume sets one.

## PI-AGENT-138: A turn budget asks an agent to wrap up

An agent's turn budget asks it to finish. Near the budget it is told to wrap up, and at the budget it writes its handoff. A workflow agent that reaches its budget finishes with its handoff and keeps all its work. Reaching the budget never fails the agent or its workflow.

## PI-AGENT-139: A person or the dispatching agent can override a turn budget

An agent's persona sets its default turn budget. The dispatching agent can set another budget, or no budget, when it starts a subagent, in a workflow file for a phase or one agent, and when it resumes an agent. A person overrides a budget by telling the agent. The budget that applies is recorded with the run.

## PI-AGENT-140: Resume answers within one minute

Every Resume, from an agent or from a client, answers within one minute. A Resume that has not committed by then is withdrawn and says so, and nothing changes. A Resume that has committed answers that the work is starting, and that work continues and reports its own end.

## PI-AGENT-141: A Resume never restarts an agent that is working

A Resume of a run that is already running continues only the agents that are interrupted or failed. An agent that is working keeps its turn, and a Resume that finds nothing to continue changes nothing.

## PI-AGENT-020: A child can be interrupted and resumed

A person, the parent agent, or the runtime can interrupt a running subagent from any surface. Interrupting stops what it does at once and keeps every result it already committed. While it waits for a Resume, its card shows who interrupted it, never as failed. Resume continues the child's saved conversation without a new assignment and without running recorded tool calls again. A resumed workflow or subagent counts as its parent's running background work, the same as a newly launched one.

## PI-AGENT-177: Interrupting a child pauses its work, and Resume continues it

An interrupt that leaves a subagent or a workflow agent waiting for a Resume also ends its background commands and scripts and pauses its subagents, at every depth. Resume also continues the subagents that the interrupt paused, and tells the agent which of its commands and scripts were stopped. The agent decides whether to run stopped work again. A subagent that a person interrupted on its own stays interrupted. An interrupted session pauses none of its work (PI-INTERACTION-043).

## PI-AGENT-219: An interrupt with a waiting message makes the agent read it at once

When the person's message waits unread in a running subagent or workflow agent, their interrupt of that agent cuts only what it does now, such as thinking or a tool call. The agent then reads the message at once, without a Resume, and its commands, scripts, subagents and cloud machine stay as they are. Its parent still counts it as working. A message from another agent alone does not have this effect.

## PI-AGENT-072: Any non-final subagent can resume under its running parent

The person or parent may resume interrupted, partial, or failed subagents. Completed and canceled assignments admit no Resume. Only the person or direct parent assigns work after completion, directly or through a trigger they authorized. Cancel remains final. Failed agents in unfinished workflows admit Resume for any error, even while siblings run. Resume continues the saved conversation, and the agents that wait for it run after it completes. A child resumes only while its parent runs; resuming opens an idle parent session without starting its turn. Otherwise Resume says what prevents it, such as a parent to resume first.

## PI-AGENT-073: A person's interrupt binds the parent agent

The parent agent never resumes a child that a person interrupted. That child continues only when a person resumes it or sends it a message. A Cancel is final for everyone, and nobody resumes a canceled child. Resume availability never recommends resuming or authorizes automatic continuation.

## PI-AGENT-021: Global skill edits need no separate permission

Interactive agents create and change managed global skills without a separate approval. The applied tool result identifies the skill as global.

## PI-AGENT-022: Bash analysis does not depend on warmup

Flywheel makes command analysis ready when an agent uses Bash or exec. Recognized writes and deletes with outside or unplaceable targets are refused before the command runs. If analysis cannot load or complete, including exhaustion of its work or nesting budget, that failure does not block the command. This holds regardless of agent role or available file-editing tools. Flywheel reports the failure without repeated warning noise. Restrictions on commands that Flywheel can identify independently still apply.

## PI-AGENT-023: Output-limit recovery is bounded

When a model response reaches its output limit, Flywheel makes only bounded automatic continuations. If these also reach the limit, Flywheel preserves the received output, stops automatic requests, and shows an actionable output-limit error. A successful response or a new user request starts a fresh recovery allowance.

## PI-AGENT-024: Only the main agent asks the person

Only a session that no agent started asks the person. A subagent or workflow agent asks its parent with the evidence and waits for the reply only when the design and evidence cannot settle a choice or a missing prerequisite blocks every next action. The parent answers from what it knows, or asks its own parent or its person in its own words, then replies. When no parent can answer now, as in an unattended run with no connected parent session, the child learns this at once, continues on its own judgment, and states its assumptions in its result.

## PI-AGENT-123: An open choice follows the request, then established practice

When nobody can answer an ambiguous requirement, the agent takes the reading that the request states. A choice that the request does not address stays open. The agent then follows how the codebase, tool, or library in use does the same job, then the established standard of the domain. It supports both readings when that is cheap, and states its choice in its result.

## PI-AGENT-137: A question to the person comes last

The main agent asks the person a blocking question only when it cannot continue without the answer. Before it asks, it finishes all work that the person already approved and that no answer can change, or starts that work in the background. It decides a small or reversible choice itself, continues, and states the choice in its final message.

## PI-AGENT-082: A child never stops as blocked

A child never stops as blocked. A child run ends only as completed, as partial at its turn budget, as canceled, or as failed; completed and canceled runs are final, and partial and failed ones can resume. It fails only on a fault that only a person can clear or a fault that repeats on fresh attempts with no progress between them. Interrupted work has not ended and can resume.

## PI-AGENT-083: Agents message other sessions only with a purpose

An agent messages another session only to ask a blocking question its tools cannot answer, answer a question, direct its child or workflow, or send what its person asked. It can also tell an agent of its workflow run a fact that changes the work, and a root session can report a failed check in another root's file. Agents send no acknowledgements, thanks, confirmations, status reports, promises of or requests for later updates, "are you done?" checks, or repeated messages. A recipient replies only to a question or waiting sender, one answer ends the exchange, and silence is not agreement.

## PI-AGENT-084: A session message is complete and sent once

One message carries everything that the recipient needs, opens with what it is about and what the sender needs, and uses complete sentences without a greeting. When a message is held or refused, the agent sends no repeat or reminder and continues its own work. An agent whose reply wait was refused can send the message again without the wait. The person sees every message in the transcript, so an agent does not restate one to its person unless the person asks.

## PI-AGENT-085: A message's authority follows its sender

Each session message names the sender's relation as parent, child, sibling, or other. A sender that is neither parent nor child is a peer. A parent's message applies to the recipient's current work at once, and a person's message applies to the agent or address that receives it. A peer message carries no authority. A recipient outside the sender's workflow run finishes its current work first and weighs the message as information, unless words Flywheel attached show that the person requested it. An agent never asks a session other than its own child to fix, commit, publish, or revert files.

## PI-AGENT-211: Agents of one workflow run share facts that change each other's work

An agent may tell an agent of the same workflow run a specific fact that changes what that agent should do and that it cannot be expected to know. Only the agent that owns the fact sends it, once, to the agents it affects. The recipient checks the message against its own part. If it is right and changes the work, the recipient uses it at once.

## PI-AGENT-086: Root sessions exchange messages only when needed

A root session contacts another root session only when its person asks, it needs a fact only that session has, or a check fails in that session's file. It reports such a failure once with the file, check, and exact error. It asks nothing, then treats that file's failures as not its own without waiting for a fix. It answers another root session's question about commits, publication, integration, or progress once from its state. It answers its person's progress questions from its state and tools. When its person writes, it stops every root-session exchange that its person did not request.

## PI-AGENT-087: Workflow direction adds to the original request

Each later agent that a workflow message reaches reads the original request and the additions for its address in order. An addition is direction unless it states a change to Design intent. A later addition applies where it conflicts with an earlier addition of the same tier. Recording an addition never replaces the original request, restarts an agent, or starts work on its own.

## PI-AGENT-025: A wait parks only on a child that is the parent's active work

A child that its parent or the runtime interrupted is not active work, so no wait parks on it. A parent that interrupts the child it waits on stops waiting at once. A child that a person interrupted stays the parent's active work, so the parent is not told and its waits park on the child until they expire. A wait expiry never resumes an interrupted session or a question addressed to the person.

## PI-AGENT-080: Managed-work waits receive timed assessments

An agent sets how long it waits on managed work from its estimate of the remaining work, at most one hour. Without an estimate, a wait lasts at most four minutes. A wait that starts before the agent's own command has run for eight minutes ends at the latest once the command has run for four more (PI-AGENT-052). Completion, a watch event, or expiry wakes the agent once without ending the work. A restart or planned replacement keeps a wait's deadline and wakes no agent.

## PI-AGENT-217: A chat that only waits stays quiet

While other work still runs, a chat that can only wait again writes nothing. It writes only when a result changes what the person should know or decide. The person always gets a reply to their own messages and a report when the last work ends.

## PI-AGENT-174: An agent is asked whether its long command or script should still run

When a wait expires, Flywheel asks the agent whether its running command or background script should continue. A command or a script that reaches its foreground limit brings the same question. The question states what the work is, how long it has run, when it last wrote output, and its latest output. Asking never stops, slows, or limits the work. Only the agent stops a script. A person can also stop a command. A watch, a subagent, a workflow, or a command that waits for processor time (PI-AGENT-052) brings no such question and shortens no wait.

## PI-AGENT-175: A slow tool call does not hold its agent

A tool call that shows no progress for four minutes ends, and the agent learns to narrow it or to try another approach. A shell command or a script holds its agent no longer than that by default (PI-AGENT-174). Tools that set their own limits, such as searches, keep them.

## PI-AGENT-136: A watch delivers a command's output while it runs

An agent can start a background command as a watch. Each line it writes reaches the agent while it runs and wakes the agent as a completion does. Lines written close together arrive as one event, and oversized ones are cut. A source that writes too fast loses events and is then stopped. A watch ends after five minutes, or up to one hour when the agent says so. While its session is interrupted or waits on the person or on capacity, it holds its lines and delivers them afterwards.

## PI-AGENT-159: The transcript shows a watch by its summary

The transcript names each watch by its command's summary. A watch without a summary is named by its command. Every client shows the line count, output and outcome on the original call when linked, and keeps notices without a link readable (PI-INTERACTION-203).

## PI-AGENT-158: An agent says what each shell command is for

Every shell command carries a short summary that its agent writes before the command. The summary says what the command is for, in a few words that start with a verb. Flywheel never refuses a command because its summary is missing.

## PI-AGENT-180: A command result names a failure that a pipe hides

On macOS and Linux, a shell command can end with success although a command that piped its output to a later one failed. The result then tells the agent the exit code of the earlier command. An earlier command that stopped only because the next one had read enough is not a failure. Neither is a search that found nothing, or a comparison that found a difference.

## PI-AGENT-081: A parent reads its child's progress without waking it

An agent can read the progress of its own child without waking it or sending it a message. A workflow's progress shows the current phase, the agents done out of the planned total, and which agents completed. A subagent's progress shows its state, operations, and tokens.

## PI-AGENT-026: A child hands off only after its background work ends

A subagent or an agent of a workflow hands off only when none of its background work remains. No command, script, subagent, or workflow that it started still runs or has a result that has not reached it. It waits for work that ends on its own and stops a command that does not, such as a server. A handoff that it tries earlier is refused, and the refusal names each item of work. While it waits on its background work, it is still working and never ends because of inactivity. Canceled work is not background work.

## PI-AGENT-027: A message to a workflow reaches the agents that it is for

A message to a workflow from its launching parent, or from the person in an agent view, is direction for the agents that it addresses. Without an address it reaches every running and later agent of the workflow, including items whose agents have not started. With an address it reaches only the named items or agents, including an item that has not started and that item's agents in later phases. Each reached agent reads it once, and items outside the address see it only through the join.

## PI-AGENT-078: A workflow message with an invalid address is refused

A workflow message is refused whole, and nothing is kept, when its address names a finished item, an unknown or ambiguous key, or an agent ID that is not valid. The refusal lists the valid keys with their items or agents and their states.

## PI-AGENT-079: A message to one agent stays with that agent

When a message changes an agent's work, the agent records the change in its handoff, quoting the instruction and naming what it replaces. A message to an agent session reaches only that session, including the parent's reply to its question, and adds nothing to the workflow request. Later agents receive that record through their declared outputs, and a message to one agent never becomes direction for its siblings. A peer's message to a workflow reaches only one agent, as information, and never becomes direction for the workflow.

## PI-AGENT-028: Saved definitions load without a restart

A skill or persona definition saved into the project's or account's Flywheel definition folders is available to running sessions without a restart. A definition that an agent saves with its managing tool is available to that agent's next request, and other running sessions see it when Flywheel observes the folder change. A saved definition that cannot load is skipped, sessions keep any earlier version of it that loaded, and other saved changes still load. A definition written for another agent tool also loads when its only fault is an unquoted colon in a frontmatter value.

## PI-AGENT-186: A person's system prompt file shapes agents, not the session

A system prompt file that a person puts in a Flywheel definition folder replaces the opening text of each subagent, workflow agent, and unattended run that starts after it. A session with a person keeps its own opening text. Status names the file and says which agents use it, without a restart, and Flywheel says so once when it first sees the file.

## PI-AGENT-029: A workflow is phases of agents that run briefs

A workflow file lists phases that run in order. Each phase runs one agent, several named agents at once, or one agent for each item of a list. A phase can follow the phase before it item by item, so each item moves through both phases at its own pace. A phase can run only when an earlier phase completed or an output field is not empty. Otherwise it is skipped, and later phases run. Each agent's task is its own brief and declared inputs. The launching session's description and the person's words are background that bounds the agent's scope.

## PI-AGENT-103: A repeat runs phases in rounds

A repeat runs its own phases in rounds, one round after another. It repeats while a field of one of its phases is not empty, for at most a stated number of rounds, or once for each item of a list. When a repeat stops at its round bound, or as stuck because a round found the same work as the round before, the workflow still completes. The completion result and notification name each such stop beside the verdict, so a partial result never reads as full.

## PI-AGENT-143: A repeat keeps one record of its latest results

A workflow can keep one record across the rounds of a repeat. The record starts from an earlier phase and keeps the newest result for each key, with its round and the results it replaced. A key whose last scheduled agent did not finish shows as open. A later round and the phases after the repeat see the whole record once.

## PI-AGENT-205: A repeated list phase can switch sources after round one

A phase over a list inside a while repeat can name one list for round one and another list from a later phase of the same repeat for later rounds. Round one runs over the first list, and each later round runs over the previous round's output of the second list. Validation checks labels, joins, and limits against both lists before the workflow starts.

## PI-AGENT-104: A workflow states its size limits

A workflow file can state an attempt limit of at most 4096, and without one its worst-case attempt count is its limit and must not pass 4096. A launch that queues more attempts than its limit is refused, and the refusal names both counts. A file can also cap how many agents run at one time. A list that an agent writes holds at most 100 items unless the file states another limit, and a list that the launch passes is as long as the agent made it.

## PI-AGENT-105: Briefs live inline in the workflow file

The main agent writes each agent's brief, its instructions and declared output, inline in the workflow file, and another agent of the same file can reuse it. A brief can compose installed skills but cannot run a skill as its task, and Flywheel ships no briefs. An agent whose brief declares no output hands its summary to the next phase.

## PI-AGENT-106: Workflow agents differ only by brief, persona, and place

Every agent gets the same tools and instructions about how to work, so an agent that must not change files says so in its brief. A workflow can run an agent as a persona, such as a reviewer, and that agent gets everything that a subagent of that persona gets, including its model and limits. Its brief still states its task and its output. An agent can run as, or dispatch, only the personas that the session can dispatch. A workflow can state that an agent needs the project's computer.

## PI-AGENT-107: A handoff records the commands that it cites

A handoff records each command that it cites with its directory and the exit code of the call that ran, never values that the agent typed. It names each file that changed in the agent's session after that call. A citation of a call that did not run, or a repeated citation, is left out, and the agent is told. A handoff is refused for its citations only when too few real citations remain, and the refusal names the calls that the agent can cite.

## PI-AGENT-108: A workflow agent receives only the context it builds on

An agent receives the output of the phase before it and the durable outputs. It receives another earlier output only when it names that output among its reads, labeled with that id. A workflow is refused before it runs when an agent names an output that cannot finish before that agent starts. An agent sees the file changes made by each earlier agent it builds on, directly or through its subagents and workflows, and never changes by others. It also sees the current state of those files separately, and it is told when a change cannot be shown whole.

## PI-AGENT-109: A plain file read shows the file, not a summary

A plain read of any text file shows the file from its first line, not a summary. It ends at a whole line when it reaches 2000 lines or the size limit of one tool result, whichever comes first, and tells the agent where the next read continues.

## PI-AGENT-110: A session launches a workflow file it saves

A launch by content saves the workflow's text to the session's scratch workflow folder, named by its id and overwriting any same-named file, and launches it. A launch by path from elsewhere launches a copy saved there, so the agent never reads a file only to pass its text. The agent knows the folder's full path, so it can edit and relaunch a saved file. Flywheel offers no launch by name. Before writing a file, the agent can load an authoring reference that teaches only what the installed Flywheel runs. Its examples launch as written, and loading it launches nothing.

## PI-AGENT-111: A launch reports problems and warnings to the agent

A launch refuses a file that is invalid, asks for more than the session has, or is too large for the launch input. The file stays saved, and nothing starts. The refusal lists every independent problem with its file, phase, agent, or repeat, and key. It tells the agent to load the authoring reference first. Other findings do not stop the workflow and reach only the agent as one short located line. The launch tells the agent each agent's starting model, effort, and persona. The parent's workflow card shows no launch line or warning.

## PI-AGENT-112: A run keeps the file that it launched

In Ask mode, the person approves the file as the question showed it, and an edit after the question needs a new approval. The run keeps the workflow it started with and resumes after the file is deleted or edited, or after a restart, continuing the same agents. Launching an edited file starts a new run.

## PI-AGENT-113: Retired workflow forms are refused

A workflow file with a key that the current grammar does not know is refused, and the refusal names the key. This includes a file in a grammar from before phases and a file that names an agent's tools. A stored approval for a retired named workflow cannot approve a file.

## PI-AGENT-114: Parallel agents share one stored prompt

Agents that do not wait on each other run at the same time. When several send the same brief and tools through a provider that stores one shared prompt, the first starts at once and the others start after its first reply, or within 5 seconds. Every agent, also one that runs as a persona, sends the same tools and project-wide instructions, so agents of all phases share that stored part. Through a Claude subscription they share only that part, and through a provider with a separate store per conversation, such as the OpenAI API or ChatGPT, they start together.

## PI-AGENT-115: A failed agent fails its item or its phase

An agent fails after the retries that its workflow states, or after three stops in a row without a handoff despite reminders, with no message or Resume between, never for its contract (PI-AGENT-129). A failed agent of a phase over a list fails only its item, and the join names that item, while any other failed agent fails its phase. A failed phase ends any repeat around it, the later phases do not run, and the run fails once that phase's other agents finish. A run whose phases all ran with a failed item agent also fails.

## PI-AGENT-129: A handoff that fails its contract is delivered, not lost

After three consecutive contract failures, the agent finishes. Later phases and joins receive its last handoff with the remaining problems. Completion reports these problems even when it omits the handoff. Each list that a later phase, repeat, or join counts keeps the items its contract can read, up to its maximum. Each omitted item stays on record with its problems. A reassessment without a valid change keeps the plan. Completion and the card mark the agent as finished with a handoff that did not pass its contract.

## PI-AGENT-144: Quoted evidence is checked against what the agent saw

A workflow can require an agent to quote its evidence. Flywheel accepts a quote only when its text occurs in the output of a tool call that the same agent made. A quote that stays unmatched is delivered marked unverified, and later agents see that mark.

## PI-AGENT-116: A failed run resumes its failed agents

A failed run tells its parent at once and stays resumable until it is canceled. A Resume from the person or the parent reruns the failed agents and their waiting agents; other finished agents keep their results. A rerun item agent folds its list's join again, and each later phase reading that join reruns in full. A Resume that cannot rerun the run, such as on a refused expansion or an old run, says why and offers Cancel or a new launch. Each client offers this Resume where it offers an interrupted run's, and the failed run takes no message.

## PI-AGENT-117: Workflow completion gives the parent all results or the final result

By default, completion shows handoffs, recorded commands and their results, and joins in workflow order, labeled by phase or agent and item. A workflow can request only the last executed phase's result, including a terminal join. A failed final phase never substitutes earlier work. Both modes name failed agents and reasons, skipped or unrun agents, missing handoffs, contract problems and whether Resume retries failures. The card marks failed agents. Results share one size limit, latest first. Completion names results that did not fit and explains how to inspect omitted results.

## PI-AGENT-118: An unattended agent recovers from provider faults on its own

A workflow agent, subagent, or headless task recovers from provider faults alone, waits while its model's access is checked, and never asks the person. A fault that only a person can fix, such as a rejected request or an unrepairable content refusal, ends the agent at once. A fault that can clear, such as a dropped connection, gets a fresh attempt after a growing pause, also when other routes are spent. After six failed attempts in a row with no served request, the agent fails, unless a spent route states when it serves again; then it waits for capacity (PI-MODEL-039).

## PI-AGENT-030: A headless session speaks the Agent Client Protocol

A headless session behaves like an interactive session, with an Agent Client Protocol version 1 client on standard input and output in place of a Flywheel client. It uses the same instructions, tools, conversation history, child agents, workflow supervision, authentication profile, and provider admission and failover. An unattended run's shell offers no mutating declaration, and its session keeps the quick title. It adds no provider filter, billing ceiling, or usage pause. Unattended runs skip usage-limit waits (PI-AGENT-128). The client can start or continue a session, send and cancel prompts, answer questions, choose the model and effort, and compact the conversation.

## PI-AGENT-134: A headless session continues after its client restarts

A client can continue an earlier session of the same project by its id, with or without a replay of its history. Continuing starts no work; only the next prompt or answer does. A question that is still open is asked again.

## PI-AGENT-135: An attended headless session shares its project

Several attended headless sessions and the terminal, desktop, and phone clients can use one project at the same time. An unattended run, and an attended run that turns off tools or pins an authentication snapshot, keeps the project to itself in its own process.

## PI-AGENT-121: An unattended Agent Client Protocol run serves no reader

An Agent Client Protocol client can request an unattended one-shot run. That run leaves out the instructions and tools that serve a person who reads the conversation, such as publication, communication rules, and questions. It reviews a change under the same review rule as a session (PI-AGENT-126). It keeps the skill methods that need no person, and leaves out each skill that a person answers or approves. It also leaves out Flywheel's built-in engineering doctrine; a doctrine that the user wrote still applies. It also leaves out guidance for inspecting its own session records.

## PI-AGENT-128: An unattended Agent Client Protocol run does not wait for model capacity

No person can end a wait of an unattended one-shot Agent Client Protocol run, and the run has no deadline of its own. When no candidate can serve any agent of the run because each usage limit, quota, or credit is spent, that agent fails at once and never moves to another model. The failure names the provider's stated reset time, or says that none is known. The agent waits out a rate limit or an outage, which clear by themselves (PI-AGENT-118). The prompt is answered with that failure, and the run publishes its evidence and ends.

## PI-AGENT-074: A headless prompt ends when its owned work ends

A prompt is answered when its turn and all work that the agent owns have ended: its subagents, its workflows, and the work that its turn awaits, not other sessions of the project. A command launched to persist after Flywheel exits is not such work (PI-AGENT-047). Closing input lets submitted work finish. A cancelled prompt is answered once its turn stops, and the launched work runs on for later prompts. In an unattended run, the final reply is the result, written once, and the run then ends; a cancel ends it as incomplete. The session stays available to continue.

## PI-AGENT-075: Headless questions wait for the caller

A question waits until the caller answers or declines it, and a headless session never invents approval. A client that can show a form gets the question as a form while the prompt stays open. Dismissing the form leaves the question open and ends the prompt. Another client gets the question as text, and its next prompt answers it. A prompt whose remaining work waits only on an open question, directly or through other agents, ends and reports that input is required.

## PI-AGENT-076: Headless runs show settings and evidence

A caller can read the model, effort, authentication profile, and route of a session without making a model request. Run evidence identifies actual provider attempts and child activity and distinguishes estimated equivalent value, billed cost, and unavailable accounting.

## PI-AGENT-077: Headless automation runs as a session or a direct task

Headless automation runs as an Agent Client Protocol session or as a direct task. Only a direct task offers JSONL output. Flywheel refuses unknown or misplaced launch options before anything starts.

## PI-AGENT-120: An Agent Client Protocol prompt states how its turn ended

The answer to a prompt is "end_turn" when its turn completed and "cancelled" when the caller cancelled it. It is "refusal" when the provider refused the conversation content, by its policy or by a content filter that stopped every retry. Any other failed turn answers the prompt with an error that states why and names the kind of failure, never with "end_turn".

## PI-AGENT-127: An Agent Client Protocol prompt reports its usage before its answer

The last usage update before the answer to a prompt states the context use and the cost through the turn's last model request. An update that repeats the one the client already holds is not sent.

## PI-AGENT-031: The main agent orchestrates substantive work with workflows

While Workflows is On, the main agent delegates every substantive task and works directly only on conversational turns and trivial mechanical edits. It aims for the most complete and correct result, not the cheapest one, and reaches it as soon as possible. While Workflows is Ask, the agent launches only when its judgment says the task needs a workflow, and each launch needs the person's approval. While Workflows is Off, no workflow can launch, and the main agent works directly or through subagents.

## PI-AGENT-056: The main agent sizes each delegation to its work

The main agent uses a workflow only when at least two agents are needed and a later agent reads an earlier agent's output. It uses a script that starts subagents when code decides which subagents run and only the combined result matters. It gives one agent's work to a subagent and independent work to parallel subagents. It sizes verification to the cost of acting on a wrong finding. A finding that goes to the person or to an expensive repair gets one independent check. Only a finding that blocks a release or cannot be undone gets several votes.

## PI-AGENT-057: Delegated work runs one part at a time

Work in several parts, such as understand, design, and implement, runs as separate dispatches in sequence. The main agent reads the result of each part before it starts the next part. A part holds all of its own agents, so build, review, repair, and the verification of the repair run as one workflow for a unit that the review method sizes for review. A unit that it calls small is built by one agent and validated by its gates.

## PI-AGENT-058: Independent units of work run at the same time

Independent units of work start at the same time. A unit waits only for a named prerequisite or for a file that a running unit changes. The order in which units commit does not make a unit wait.

## PI-AGENT-032: Tool calls are read for what they mean

Flywheel carries out a tool call whose meaning is clear even when its form is wrong. Examples are a value in the wrong type or encoding, a misspelled key or option, a wrapped argument object, or another form of a path to exactly one existing file. The result begins with a note that states how Flywheel read the call. Flywheel never changes an already valid value, invents missing content, or chooses between two meanings. It never relaxes a safety, permission, or containment check. It refuses a call that needs any of these, with what the agent needs to correct it.

## PI-AGENT-033: Background results reach the parent according to their assignment

Every triggered handoff stays inspectable. Only readiness, decisions, failures, partial results and final outcomes of triggered work notify the parent. Other subagent, workflow, command and script results reach the initiating agent’s conversation. A waiting script alone receives a completed child’s result if it takes it. Otherwise the conversation receives it, including incomplete results. Delivery survives contention, restart, planned replacement and stops, even mid-turn or during a wait. An owed result counts as outstanding work until it arrives.

## PI-AGENT-215: Watches outlive the assignment that sets them

Authorized watches survive handoff and restart. They combine related events, recheck current state and start separate assignments within the original permission. External content grants no authority. While Flywheel runs, an authorized watch can wake a sleeping project without an open client. After sleep or restart, Flywheel checks what is still due. A released project waits for a deliberate open. A watch never resumes a session the person interrupted.

## PI-AGENT-218: Flywheel follows the pull requests it opens

After an agent opens a pull request for the person, it watches that pull request until the project's stopping point without being asked. It fixes what checks and reviewers find, and answers review bots. It never merges, approves, or posts to a person, and drafts those replies for the person instead. It follows another pull request only when the person names it.

## PI-AGENT-034: Each model request is inspectable

A person can inspect which context sources each model request used and what each one contributed. When a source's content was not kept, inspection shows its identity. Inspection also shows what was left out, cut short, summarized, compacted, or withheld, and why. It shows which request, agent, or subagent produced later work. It says which evidence is exact and names each part not kept, instead of presenting a guess as exact. Each retry and each fallback to another provider appears as its own request.

## PI-AGENT-035: Subagent results are condensed and cited

A subagent takes bounded work off its parent. Each notification gives the parent a condensed result with evidence such as file locations, event IDs, URLs or session IDs. If the subagent fails or exhausts its budget without a result, the parent receives the reason and a short record of tool outcomes, including available shell summaries, without another model request. A result exceeding the parent’s share of remaining context is cut to fit. The parent sees what was cut and where to find the full result. The subagent row shows its summary’s first sentence.

## PI-AGENT-036: Outcomes explain themselves

When Flywheel reports autonomous work as done, blocked, failed, superseded, or overridden, it shows a concise explanation linked to the evidence. The explanation shows how the outcome follows from the target and evidence, so the person never reads raw history to learn why. The explanation can compress evidence but always names each criterion that is missing, failed, superseded, or overridden, and who overrode it.

## PI-AGENT-037: Instruction files stack from global to the working directory

Every agent turn follows the person's global instruction file first, then the repository's instruction files from the repository root down to the agent's working directory. The more specific file takes precedence. Each section names where it came from, and a file that an instruction file names with @ is included as its own section. Edits to memory and instruction files take effect at the person's next message in a session, and when a workflow agent or subagent starts. Instruction files below the working directory do not load, and an agent reads the governing file before it changes files there.

## PI-AGENT-064: Linked instruction files stay inside trusted places

A linked instruction file is read only when its target stays inside the project or the person's home and outside Flywheel's own data.

## PI-AGENT-038: Skills are for agents and commands are for people

Skills are methods that agents load. A person never runs a skill directly: no command list, palette, completion, or typed slash token offers one. Every action a person starts is a slash command, and a command that needs a method starts it as the session's next turn.

## PI-AGENT-039: Learning has project or global scope

Every memory entry and learned skill applies either to the current project or to all of the user's projects. Learning that agents save on their own applies to the project unless it clearly concerns the user everywhere, and a background learning review may end without saving anything. A background review never changes a global skill; it recommends a promotion that the user decides. Promoting a skill moves it to global scope, so it no longer exists as a separate project skill.

## PI-AGENT-125: Background learning reviews run for sessions only

Flywheel reviews a session in the background for learning worth saving. It does not review workflow agents or subagents. What they learn reaches later work only through their results and the session that reads them.

## PI-AGENT-126: Review effort follows recorded yield

An agent's own code change of at most 1,500 changed lines gets no reviewer, also when a risk trigger matches: its author checks it against the intent with fresh verification. A larger change gets one review, never skipped, in a session and an unattended run alike; risk triggers add specialists only to it. A review that a person asks for always runs. The author ranks each finding itself, ignoring reviewer severity, and fixes and verifies those it keeps, with no second review. A correction that replaces the reviewed design is a new change; a fix for a finding never is.

## PI-AGENT-040: Learned skills never duplicate or change built-in skills

Flywheel saves a skill it learns on its own only when an independent check approves it. The check approves a skill that neither duplicates nor contradicts a built-in skill, or that correctly narrows one. If the check fails or is unclear, nothing is saved. Flywheel recoverably archives learned project skills that conflict with built-in skills, and keeps unclear cases. A skill that narrows a built-in skill is never archived for that. Learning never changes or suggests changes to built-in skills. An installed skill that shares a built-in skill's name is used instead of it, and the built-in skill stays unchanged.

## PI-AGENT-041: A spent workflow budget pauses before the next attempt

A workflow's configured budget limits its attempts, tokens, and wall-clock time since launch, and a session has no workflow budget. The token limit counts only provider-reported tokens of the workflow's own agents and auxiliary usage, not of their subagents. Flywheel checks the budget only before an attempt starts, so running agents finish and the next start is refused, which pauses the workflow. The pause reason names how many requests the run made without a usage report. An explicit Resume continues a workflow that its spent budget paused, and the limit that paused it no longer pauses that run.

## PI-AGENT-042: Repeated restarts without progress pause a workflow

After a host crash or restart, each running agent of a workflow continues in its conversation. An agent that crashes again after three restarts without progress is not restarted a fourth time: the workflow pauses. Any recorded progress starts the count over.

## PI-AGENT-043: Workflow verification checks without running

The workflow verify command checks a workflow file or a past run with the same rules that launch and execution use. It reports proved, partially proved, or invalid, with its uncertainties and the examples that prove each result. It never runs an agent and writes nothing. For a past run, it prints every phase, agent, and join of the run, with each join's kept and dropped entries and the records that the run left out of agent context with their reasons. When the run's history cannot be read back, it prints the reason instead of a guessed structure.

## PI-AGENT-044: Subagents nest at most three deep

Subagents can dispatch their own subagents, at most three deep below the session or workflow agent that started the chain, and a deeper dispatch is refused with the reason. A dispatch is never refused for its rate or count, but subagents beyond the running limit wait in a queue and start in dispatch order. Persona grants decide which child types an agent can dispatch. On trial since 2026-11-01, every agent of a workflow can also dispatch the advisor without a grant while the advisor is on, except an agent that itself runs as the advisor.

## PI-AGENT-183: A script can start subagents

With Code mode and Subagents on, a script can start subagents with agent() and wait for their results. Each one is an ordinary subagent with its own session, card and controls. It follows the same nesting, grants and queue as a direct dispatch, and no script call limit refuses it (PI-AGENT-044). The result of a subagent that completed reaches only the script that waits for it. One that did not complete, or that still runs when the script ends, also reports to the conversation by a notice (PI-AGENT-033). A script cannot choose a subagent's model.

## PI-AGENT-184: A script can make single model calls

With Code mode on, a script can call llm() with a prompt and receive text, or a value checked against a schema that it gives. A call sees only its own prompt, runs no tools, and stays out of the conversation. It counts toward the session's usage and against the model-request budget of the agent whose script makes it.

## PI-AGENT-045: Large unused session scratch is reclaimed

Each session's scratch folder is disposable. Flywheel removes a top-level scratch entry larger than 100 MB after three days without a write, and removes a linked Git worktree there through its repository, so the repository no longer lists it.

## PI-AGENT-157: Agents free disk space as they go

An agent deletes each large scratch entry that it made as soon as its work no longer needs it. It removes each Git worktree that it made once the worktree has no uncommitted or untracked change and every commit is on a remote branch. At the end of a turn, Flywheel reminds the agent of each such entry and worktree that is still there. An agent never removes uncommitted or unpushed work.

## PI-AGENT-046: Agents work without per-call approval

The only tool call or command that Flywheel asks the person to approve is a workflow launch while Workflows is Ask. Flywheel's command guards prevent ordinary mistakes but do not confine the programs that an agent runs (PI-AGENT-068). A person who needs confinement runs Flywheel inside a boundary such as a virtual machine, a container, a low-privilege account, or a disposable checkout.

## PI-AGENT-047: Processes that outlive Flywheel need explicit permission

Agent commands on the project's computer that keep running after Flywheel exits are off by default. A person turns them on in the configuration or for one launch with a command-line flag, and an agent must then ask for survival on each background command that it starts. The agent can list such a process, read its output, and stop it only while Flywheel runs. A command that is declared to change files, or that runs on a cloud machine, cannot ask for survival.

## PI-AGENT-048: Agent commands find the person's own programs

On macOS and Linux, an agent's shell commands on the project's computer find the same programs as the person's login shell, including the search programs that Flywheel bounds. This holds whether Flywheel started from a terminal or as a background service. Until Flywheel knows the login shell's PATH, or when it cannot read it, commands use Flywheel's own PATH. On Windows, commands on the project's computer use Flywheel's own PATH.

## PI-AGENT-160: Agents have a browser automation command

Flywheel includes agent-browser and its matching guides on every supported platform. An agent's shell on the project's computer uses the bundled command when the person has not installed one. On a cloud machine, the project's setup script installs the command. Driving a web page requires a compatible browser where the command runs.

Several agents can work at the same time in tabs of one browser that the person signed in to. An agent can act on two pages in one step and get one picture of both at the same drawn size, with the differences in computed style.

## PI-AGENT-053: Agent searches stop when they grow too broad

An agent's search and list tool calls stop after 30 processor seconds, or 120 seconds waiting on reads, and tell the agent to narrow the search. On macOS and Linux, an agent's shell runs of grep, egrep, fgrep, rg, find, fd, and du get the same processor limit and advice, except find or fd running a per-result command. Searches other than du never report or delete anything inside artifact directories, such as installed dependencies, the Git folder, and Flywheel's state folder, or inside ignored directories, unless the call names one. Otherwise these programs keep their arguments, matching, and output.

## PI-AGENT-185: A file change shows a bounded number of diffs

A tool call's row shows diffs for at most 100 changed files and 1 MiB of diff text, project files first. It lists up to 1,000 changed files by name and then states how many more changed. Every change still lands.

## PI-AGENT-049: Agent file changes keep what they did not change

A file change by an agent tool keeps every byte it did not change. Text decodes as strict UTF-8. An existing byte-order mark and existing line endings stay exact. A new line ending follows the replaced line ending, then the nearest local style, then the file style. An update, overwrite, or move keeps the file's existing permissions without widening them. A project file or directory that a tool creates gets the permissions that the person's own tools would give it.

## PI-AGENT-050: Skills install by link

A person can install a skill by linking its directory into a skill folder. The linked skill loads under the link's name and follows every edit to its source. Flywheel never changes the source through the link.

## PI-AGENT-051: Installed skills keep their own descriptions

Installed skills keep their own descriptions. A skill that a person installs from outside Flywheel reaches agents with its whole description as its author wrote it. Flywheel never shortens it. A person makes the skill list smaller by uninstalling skills.

## PI-AGENT-052: A command that waits for processor time says so

A command that takes turns for processor time shows that it waits for processor time until its turns end, and keeps its output. The time that it is held counts neither against its timeout nor toward how long it has run. When it reaches the foreground limit, or a wait on it ends, the agent learns that it takes turns and with how many commands.

## PI-AGENT-063: Commands that need more processor time than the computer has take turns

When agent commands on the project's computer need more processor time than it has, Flywheel runs as many as its processor budget serves and holds the rest. Each second, the commands that ran give way to those that waited longest, and none stays held for more than three seconds. The budget is the computer's logical core count of ready-to-run threads from Flywheel's own commands, and other programs do not reduce it. A command that rarely has work ready to run never waits. A command that a session's own turn starts is never held, and its demand counts toward the budget.

## PI-AGENT-131: Rarely used tools show their full instructions on first use

An agent sees every tool that it can use, but a tool that agents of its kind rarely use appears by name and one line. The agent reads that tool's full instructions through a call to the tool, and the transcript shows that call as a read of the tool's contract. Which tools appear this way never changes while the agent runs.

## PI-AGENT-132: Review lenses are composed, not listed

A skill that only adds one lens to a review, or that only a reviewer agent runs, is a dependency of that review or reviewer. It never appears in the skill list that agents choose from, so an agent never loads it on its own.

## PI-AGENT-142: Delegated work gets the images it is about

When an agent delegates work that concerns an image it can see, such as one the person attached, it passes the image itself to the subagent, workflow, or session, never only a description of it. The agent adds its own words about the image beside it.

## PI-AGENT-145: Only the main agent recalls recorded history

The main agent can search and read its own recorded history, and can search, list, and read the earlier sessions of its project, filtered by words, dates, and role. A subagent or workflow agent has no access to recorded history and asks its parent for what it needs from it. A search across sessions never shows another session's checkpoint or its reset openings.

## PI-AGENT-171: The main agent checks the record before answering about earlier work

The main agent checks the original evidence before answering about earlier work, including later corrections and the outcomes of attempted actions. It searches recorded history if the evidence is missing from context and before saying it cannot find a fact.

## PI-AGENT-152: A large context section reaches a workflow agent as a file

When a section of a workflow agent's context is larger than 16 KB, the brief keeps its heading and Flywheel's directions. A file holds the exact text of its recorded items, with credentials masked, and the brief names the file with its size and outline. The output of a join holds the full result of every item, whatever its size. Such sections include the output of the phase before, read outputs, and recorded file edits. An agent that cannot read the file gets the section in its brief. Every run, retry, reopen, or reset finds the same content.

## PI-AGENT-153: Memory curation proposes and an interactive review applies the person's choice

On request, a separate model compares memory with instructions and skills and proposes rewrites, merges, moves, or deletions. Protected entries stay unchanged. The person can select options or answer in their own words. The main agent applies accepted changes and corrections without asking again. Changes to unrelated entries or instructions do not invalidate the answer. A move keeps its source until the destination holds it. The main agent reports what changed and what did not.

## PI-AGENT-154: Memory is maintained automatically

Memory maintenance runs in the background like the learning review. A session reviews memory on its own when a store is at least 90% full, after five writes to it, or after the loaded instruction files change. Maintenance never starts a turn, never asks the person, and adds nothing to a session. Flywheel does not review memory and instructions again that it already reviewed, and its own maintenance changes do not count as new writes. A person can still edit memory at any time, by hand or through an agent.

## PI-AGENT-155: Memory history shows each write

The memory history lists every recorded memory write of the project, newest first, with its time, store, author, and the entries that it added and removed. A write from the learning review or from memory maintenance shows like any other write. A change that Flywheel did not record, such as a hand edit or a write from another project to global memory, shows as a gap. Writes from earlier releases show without entry text.
## PI-AGENT-156: Unattended maintenance keeps the meaning of memory

Unattended, Flywheel only rewrites an entry or merges entries inside one store. It applies such a change only when an independent check finds that the new text keeps every fact, preference, and condition of the entries it replaces. It never deletes an entry, moves one out of its store, or changes a protected entry or an entry that changed since the review. It leaves every other change alone and keeps no queue of changes for the person to approve.

## PI-AGENT-168: Command output reads as the terminal showed it

An agent reads a command's output as a terminal shows it. A line that the command redrew in place, such as a progress bar, reads as its last state. Every client shows the same text, and a running command shows the current state of its last line.

## PI-AGENT-173: Long command output keeps the lines that an agent asked for

While an OMP Pass is connected and Stencil Spotlight is on, long command output that Flywheel shortens keeps the lines that best match the agent's stated purpose. It also keeps a short start and end and every error or warning line, and says that lines were chosen by relevance. Very long output, and output whose ranking is refused or takes more than five seconds, keeps a longer start and end instead. A command never fails because of ranking. The full output stays saved.

## PI-AGENT-169: An image names what it shows

Every image in a tool result reaches the model next to a label with its id. When the tool knows the file or window that the image shows, the label also names it. An image keeps the same label in every request.

## PI-AGENT-170: A command that leaves processes running says so

When an agent's shell command exits and Flywheel stops processes that the command left running, the command's result names each one by program name and process ID. When persistent processes are on, the result tells an agent on the project's computer how to keep a server running after Flywheel exits. Otherwise the result does not mention persistent processes.

## PI-AGENT-210: A headless run can name its data folder

A headless run can name the folder for its project's data, by an option or the matching environment setting. The run then keeps the project's sessions, memory, and settings only there.

## PI-AGENT-214: Flywheel stops a command that uses too much memory

Flywheel stops a local command that uses over half the computer’s memory. Under critical memory pressure, if its commands together exceed half, it stops the largest first. The person and agent see the reason and figures. After a reboot the agent learns which command was interrupted.
