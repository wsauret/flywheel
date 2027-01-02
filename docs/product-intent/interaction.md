# Interaction Product Intent

This document states the current intended experience for text entry, keyboard controls, surface-specific input behavior, launch and project selection, command-line conventions, and settings and configuration files.

## PI-INTERACTION-217: The person's next action takes priority

The first useful result appears without waiting for work the person does not need yet. While the person reads or types, Flywheel gets ready for what they are likely to do next. If they act immediately, their action takes priority over background work. A faster start does not move the same wait to the next interaction.

## PI-INTERACTION-208: Show what matters first and let people expand for more

On every surface, Flywheel shows only what helps a person understand what is happening, what changed, and whether they need to act. People can expand a summary to inspect the relevant details when they want them. Each expansion stays focused on the question the person is trying to answer.

## PI-INTERACTION-001: Text editing is consistent and contextual

Flywheel text fields provide consistent, discoverable terminal editing controls while allowing the active surface to reserve keys for its own navigation and actions. The message prompt and Ask User text inputs use the same editing behavior. In the terminal prompt, Up opens history only at column one, after pending input in empty prompts. Otherwise, Up and Down move vertically across displayed lines. Up on the first moves to its start; Down on the last moves to its end. Hotkey help is compact and groups the keys relevant to the active control. The Usage view presents its navigation vertically.

## PI-INTERACTION-097: Terminal prompts share completion and editing controls

In the terminal, every editable session, subagent, and workflow agent prompt offers the same editing controls, history, command completion, and file mentions. A leading slash lists only commands available in that view. Enter completes and executes the highlighted command. Tab completes it without executing it. When no suggestion is available, Enter submits the command text as typed. An open list handles its keys before the surrounding view, so Escape dismisses the list and keeps the draft.

## PI-INTERACTION-245: Ctrl+J adds a line in every terminal

In the terminal, Ctrl+J adds a line to a prompt or to a text answer, also in terminal programs that do not report Shift+Enter. In a field of one line, it submits as Enter does. The shortcuts list names it.

## PI-INTERACTION-246: Ctrl+C empties the prompt before it quits

While a modal is open in the terminal, Ctrl+C acts only on that modal. Otherwise it empties a prompt that holds text, and undo brings the text back. With an empty prompt, it quits at once when nothing runs in the sessions of the terminal's tabs. While work runs there, it says that the work continues and quits only on a second press within a few seconds.

## PI-INTERACTION-216: The terminal shows an inline hint for the highlighted command

While the command list is open for a leading slash, the hint follows the highlighted command. If its name or alias starts with the text typed after the slash, the rest appears in muted text after the caret. A hint appears only where no text follows the caret on its line. Right Arrow accepts the hint once. Escape hides the list and the hint.

## PI-INTERACTION-002: Transcript selection follows edge dragging

While a user extends a mouse selection beyond the visible transcript, the transcript scrolls in that direction and keeps extending the selection until the user releases the mouse or reaches the transcript boundary.

## PI-INTERACTION-003: Startup reaches an interactive session promptly

Flywheel shows an interactive prompt and makes the session ready promptly after launch in empty and populated workspaces. While the terminal waits for its first session, it names what it is starting now over one progress bar for the whole start. A startup failure of the background service or the project appears there with its reason.

## PI-INTERACTION-212: The terminal can open on an earlier session

The continue option opens the terminal on the session with the newest turn in the start folder's project, or on a new session with a notice when that project has no earlier session. The resume option alone opens the session list. With a full session ID, the resume option and the session ID option open that session of the project as the first tab. If the project has no session with that ID, the terminal explains why and exits unsuccessfully without creating a session. None of these options continues interrupted work.

## PI-INTERACTION-214: The command line lists project sessions

The sessions list command shows the selected project's sessions with their full IDs, titles, groups, and last activity times. A person can read the list as text or request JSON. Listing opens no session and starts no turn. Help shows how to find an ID and open that session in the terminal.

## PI-INTERACTION-004: Ask User options can require text

Ask User options can require text. Every text entry starts immediately after its option title and wraps when needed, and Flywheel submits the selected option and its text as one answer.

## PI-INTERACTION-005: Tool work appears as it happens

Flywheel shows each transcript-visible tool call and its outcome as soon as it can do so accurately, without waiting for sibling calls or the turn's end. A shell command appears once its summary or command arrives and streams output on every client as it runs, in the foreground or background, across turns. A settled command shows its settled output. A mutating command without mutation evidence adds one bounded landing report, plus applicable recovery instructions. The output area stays empty until output or a landing report arrives. It never shows transfer notices or other process-management instructions.

## PI-INTERACTION-198: A shell command shows as its summary

On every client, a shell command's row shows the command's summary in place of the command text, and the row appears with its summary once the agent starts writing the command. Opening the row shows the command. The agents list and the activity line of a subagent or workflow name the command by the same summary. A command without a summary shows its command text.

## PI-INTERACTION-139: A running command can be detached or stopped

Detach and Stop are separate controls on a running command. Detach, or the command reaching its foreground time limit, moves that one command to the background, and its row then offers Stop instead. A command that ends first stays an ordinary foreground result and never appears as background work. On the web client, both controls sit at the end of the command's own row, over the tail of a long command, so the row keeps one line.

## PI-INTERACTION-140: Stopped and canceled work reads apart from interrupted work

Cancel ends a subagent or a workflow for good. Stop ends a background command. The pending tool call in the parent then resolves. A command a person stopped reads Stopped, and one an agent stopped reads Canceled. A child a person canceled reads Canceled, and one its parent agent canceled reads Canceled by the parent, also in saved transcripts. Work that its parent agent interrupted reads as interrupted by the parent, in both transcripts. Canceled and completed children and stopped commands admit no Resume; interrupted children do.

## PI-INTERACTION-197: Only a person or the parent agent cancels a child

Only a person's Cancel or the parent agent's Cancel ends a subagent or a workflow. The runtime never cancels: closing a session, a restart, or a capacity wait interrupts the work instead. A Cancel also cancels each child of the canceled work that is not final.

## PI-INTERACTION-141: File edits preview as diffs while they stream

An open file edit shows proposed changes as a diff while input arrives, including unfinished lines, never as raw tool input. As enough input arrives, Flywheel checks syntax and applicability, and a detected problem replaces the proposed changes with a compact advisory message. Final execution replaces the preview or advice in the same view: a successful call shows the actual changes, and a failed call shows only the tool summary and error. An unavailable check or advice that arrives after final execution never delays, refuses, or replaces the final result.

## PI-INTERACTION-142: File changes start closed

On every client, an edit or write that is running or changed a file is a closed row outside routine tool groups. Each row names the files beside the tool name as they become known. An applied change then shows its added and removed lines, such as +9 -3. Opening it shows the proposed or actual changes. Warnings and failures stay visible when it is closed. Other web tool rows, except the row of a generated picture, also start closed and show their details only when opened.

## PI-INTERACTION-211: Tool headers control visibility and bodies control preview length

On every client, the tool header opens or closes its details. Clicking a shortened body expands it. Clicking it again restores the preview. A body click never closes the tool or its group. Each file in a change expands independently. Only files with hidden lines offer Show all, which becomes Show less when expanded. Selecting text does not toggle a preview. A shared read heading lists names separated by commas. Opening it shows each result under its own name, with a preview that expands independently.

## PI-INTERACTION-255: Web tool text wraps within its row

On the web client, the text of an opened tool row wraps within the row, so no line is cut at the row's edge. A command and its output share one box with a line between them. On narrow screens the box spans the text column. A code block in a message and the lines of a file change keep their line breaks and scroll sideways.

## PI-INTERACTION-143: Terminal previews show a bounded first part

In the terminal, an unexpanded output preview, diffs included, shows at most its first 20 displayed rows after wrapping, with a separate limit for each file and headings and expansion controls outside it. A diff preview appears at its final height, so nothing below it moves as its content loads. A file with hidden rows shows an expansion control that shows every line in full, and wrapped diff lines continue under the code beside the line number. Further content streams out of sight until expanded, subject to displayed retention limits.

## PI-INTERACTION-144: A removed directory reads as one change

When a command removes a directory, its row shows that directory once, with the number of files and their size, instead of each file. Expanding it shows each file's change.

## PI-INTERACTION-145: Session-note changes start collapsed

Session-note changes are clearly labeled and fully collapsed until the user expands them to inspect the content or diff.

## PI-INTERACTION-146: Write output has its own syntax palette

Write calls use language syntax highlighting, and edit and patch calls use diff colors without it, while streaming and once complete. Write highlighting uses an independently selected palette: Nord by default, with Slate and Vesper available. The selection does not change transcript Markdown, fenced code, interface colors, or edit and patch diff colors. Slate and Vesper match Nord's brightness and saturation range, and write styling is neither rainbow nor monochrome.

## PI-INTERACTION-147: Tool paths read against the session's directory

Tool calls display typed filesystem paths relative to the execution directory and keep canonical paths for navigation and file identity. Paths in a session's tool rows, links, and diffs resolve against the session's working directory on the project's computer in effect when the call ran, never the client's launch directory. This also holds for an agent on a cloud machine. History therefore reads and opens the same after a restart or from another directory. Read, Edit and Write headings show only file names. Expanded reads show any line ranges, and expanded changes keep their relative paths.

## PI-INTERACTION-148: Failures read as plain explanations

Tool failures show concise plain-text explanations, not serialized error envelopes. A failed row states the failure, never how Flywheel read the call. A failed subagent row gives one short explanation. It shows available provider detail in a quieter style except for content refusals. It never tells the person to retry by sending a message.

## PI-INTERACTION-222: A web row says what the agent looked for

On every client, a web row says in words what the agent searched for, opened, or looked for, and counts further operations. A page appears by its title or address, never by an internal reference. The row reads the same live and after the session reopens.

## PI-INTERACTION-223: Images in tool results preview in their row

A tool result that holds images previews them in its opened row on every client, also after the session is reopened and after a source file changes. Activating a preview opens the saved image in the viewer. The row of a generated picture starts open. A client that cannot show images names the file.

## PI-INTERACTION-149: A code-tool script reads as its tool calls

A code-tool script never has a row or a name on any client, live or reopened. Only its calls show, with the same grouping, failures and controls as direct calls (PI-INTERACTION-157). Their summaries show at most two lines, with an ellipsis for omitted input; ordinary shell command rows have no such limit. A script alone leaves no heading or failure count. An interruption leaves only the Interrupted notice. A background script keeps the session working or waiting. Only the agent can stop it with the process tool.

## PI-INTERACTION-241: A script's file work and web requests show as rows

On every client, a script's file read, file write, file search and web request each show as a row, or as part of one line for repeated calls (PI-INTERACTION-254). A file write shows its change or its size. A web request shows its method, address, status and size, and never shows header values.

## PI-INTERACTION-150: A subagent shows its identity and result

A subagent in the parent transcript shows its type in bold accent color, its goal, model, effort and elapsed time. An indented second line shows its state mark, with Thinking or Generating from the first output of a response, its newest call otherwise, or its completion message preview when done. Failed, partial and interrupted agents show the reason, handoff or who stopped them. Its own subagents show under it (PI-INTERACTION-330). The parent transcript renders none of the subagent's tool output, and the subagent's own session keeps its normal tool views.

## PI-INTERACTION-151: A subagent line fits a narrow width

A narrow subagent row keeps its state mark and wraps its header and completion preview rather than hiding the model or cutting the result. The opened agent and the agents list also show its type, model and effort. Choosing the line opens the agent, also after it settled, and the line never expands or collapses. Interrupt, Resume and Cancel show as the agent's state admits. On a wide web pane and in the terminal, hover or focus shows them on the header line after the elapsed time. Elsewhere a menu ends the line.

## PI-INTERACTION-337: A working subagent's second line keeps one row

On the web client, the second line of a subagent stays on one row until the agent completes, and cuts what does not fit. A new call moves nothing below it. A completion preview wraps in full.

## PI-INTERACTION-152: A subagent row follows its start and each resume

While a subagent initializes, its line shows its goal and Initializing.... An accepted resume of a subagent shows as a subagent line of its own. Only the latest accepted resume shows the subagent running and settling, and the dispatch and earlier resumes show it as interrupted. The line starts with the newest call of the child's earlier work and moves to each new call.

## PI-INTERACTION-153: Calls that control a child name their target

Message, interrupt, resume, and stop calls name their action and the name or short goal of their target, never its session identifier. Each shows its own outcome apart from earlier child work, and a rejected call does not mark that work as failed.

## PI-INTERACTION-154: A subagent's line opens its transcript

In the terminal, a subagent's line opens its ordinary transcript in a nested viewer, and Close or Escape returns to the preceding view without interrupting work. On a web pane wide enough to keep the transcript beside it, the subagent opens live in the docked panel, with its own prompt, controls and find, and its parent's transcript stays as it is. On a narrower pane and the phone, it takes the place of the transcript and keeps the parent's navigation. Escape in its composer interrupts that subagent (PI-INTERACTION-116).

## PI-INTERACTION-262: A view returns to where the person opened it

On every client, a subagent or workflow opened from a card, a transcript row, or a link opens over the view in front, or beside it in the docked panel, whichever session started it. Closing it returns to that view, and the next message goes to the session the person came from. This also holds after the terminal restarts, or the web page reloads, with the view open. One opened from a notification, a search hit, or the agents list opens over the session that started it. A run opened from a session's preview opens over that session.

## PI-INTERACTION-155: Agent controls fit a phone

On a phone-width web client, a workflow header stays on one line and its text fades behind its ⋯ control. A subagent header wraps beside its ⋯ control. Neither control takes a row of its own. The control, a long press, or a right-click opens a menu of the actions that the agent admits, each with what it does. A wider web client shows each control of a workflow as its own button on the header line.

## PI-INTERACTION-156: Every client shows the same transcript

Every client shows the same messages, calls, results, subagents, and selected thoughts in the same order. Watches keep delivery order (PI-INTERACTION-203). Opening a call previews its outcome directly: the saved text, recorded decision, file contents as read, or search matches. People can expand for the rest. Generic argument lists and routine save receipts stay out of the way. Sensitive values stay masked.

## PI-INTERACTION-157: Tool calls gather under headings

On every client, consecutive reads, listings, searches, agent shell commands, benchmarks, bookkeeping calls and compact session messages share a heading. It names actions. The spinner shows activity, without a running count. Narrow headings omit failure counts when needed to fit one line. Expanded groups show the earliest call’s start time. Terminal headings omit duration. Each row names its tool. One settled call opens directly without a heading. Running or successful edits, writes and handoffs stand alone. Handoff shows its first nonempty summary line. Conversation messages, visible thoughts, questions, agent cards and standalone rows separate groups.

## PI-INTERACTION-224: A failed call joins its tool group

On every client, a call that fails without changing a file or starting a child joins the tool group around it, and the heading counts it as failed when space permits. This covers edits, writes, handoffs, questions, and subagent or workflow launches. Each of these failures has its own row, which names the tool, its subject and the reason. In the terminal, the closed row of a refused launch takes one line, and opening it shows the whole reason.

## PI-INTERACTION-238: A search that finds nothing is not a failure

On every client, a tool group does not count a search command as failed when it ran correctly and found no match. Its row still shows the exit code. A search that could not run, such as one with an invalid pattern, counts as failed.

## PI-INTERACTION-200: Tool groups collapse from their heading

On every client, a group's heading opens or closes the group while it can grow or contains several calls. A group starts open while it can grow or has work running. It collapses when finished unless the person opened it or opened a call in it. A group that the person opened or closed stays that way. Closed groups keep their live marker during work. Nested controls act independently. Searches and jumps reveal the target call. Closing the group closes its calls.

## PI-INTERACTION-254: Repeated calls share one line

On every client, consecutive reads of the same kind share one line. Other calls share a line only when they repeat: one tool with the same name, or a name at most two characters different. Numbers and ids are no difference, and short names must be closer. Repeats follow each other, or are rounds of two to four different calls. Every other call has its own row. The line states what the names share and their count, counts up in place, and opens to the single calls. A failed routine call stays in its line, which states how many failed.

## PI-INTERACTION-201: Tool rows stay compact

In a terminal tool group, single-line rows sit directly under each other. Opening any row keeps its header in place and adds no space above it. Exactly one blank line separates a visible body from the next row. The last row has no trailing blank line. One equal gap separates top-level transcript entries, also subagents that follow each other. It is one blank line in the terminal, and smaller in a wide web window. Calls inside an open group stay close together. A subagent's quiet line and its own subagents sit directly below its line. Hidden times add no space.

## PI-INTERACTION-330: A subagent's own agents show their type, model and time under it

A line joins a subagent's own agents to the mark on its second line, and each deeper level to its parent's mark. While any of them works, the second line counts those that work, completed and failed. Agents of one parent that share type and model stand under one line that names both. Any other agent names its own. Each row shows its mark, name and working time, and a failed one says so. Times end at one edge. Only the name is cut in a narrow width. A change of state moves no row.

## PI-INTERACTION-328: One gutter column anchors every transcript entry

Every transcript entry has a dot, an arrow or a bar in one gutter column, and its text starts at one shared edge. A labeled divider starts its line in that column. Visible space always separates two entries. On the web, a time that appears stands in the gap above its entry, or beside the entry in a wide window. It covers no text and moves nothing.

## PI-INTERACTION-202: Skill changes appear as tool calls

On every client, a review that creates or updates skills appears in time order as one Skill tool call. It joins the current tool group or starts one. A group heading counts it once. Opening the row shows the recorded skill file changes. Other review notices join an existing group without adding to its count, or stand alone when there is none.

## PI-INTERACTION-203: Every client keeps each watch on its original call

Every client keeps one expandable Watch row per watched command. It pulses while active, counts delivered lines, appends output in order and shows the outcome when done. When the row is out of view, a count of new lines near the prompt leads to the output. Notices without a linked command remain readable. Watch updates do not count as calls. All clients group benchmark calls and count each as a tool.

## PI-INTERACTION-158: Spacing marks narration after tool work

When narration resumes after tool work, every client uses ordinary message spacing without a horizontal rule. The terminal keeps its single selectable blank row. Explicit labeled dividers remain visible.

## PI-INTERACTION-159: Running work never looks disabled

Messages take priority over routine tool headers. Completed counts, tool failure counts, tool error messages and exit codes use muted, regular text. Tool names use regular weight. Running work uses normal contrast, but a subagent's newest call is dimmer. A running call in a terminal tool group has a bold green tree branch instead of a dot, with or without hover. Other running rows and the group heading keep their animated markers. System errors, warnings and requests for input retain their emphasis. A row with nothing to open reads as a plain row, not a disabled one.

## PI-INTERACTION-160: A launched workflow appears in its session as a named row

A workflow launched from a session appears in its transcript marked with the workflow glyph before its name. Its header shows the workflow's goal, its total operations across all its agents, and its duration, and names no model. The card, the agents list, and the workflow's views show the name its launch gave, or a name that Flywheel generates when the launch gave none.

## PI-INTERACTION-006: Session statistics stay live and remain visible

Session statistics update as each model request in the session reports usage, including running subagents while the parent waits. Parent statistics count each request of their subagents and workflows, at any depth, once in every total, while context-window readings stay local. Final statistics remain visible after work stops, and known statistics remain visible during a refresh. While aggregate statistics are unknown, the session picker and a new session in the terminal leave them blank, other surfaces mark loading, and no surface presents partial aggregates as final.

## PI-INTERACTION-237: Recalculated totals replace the last known ones in place

When Flywheel must recalculate a project's session totals, each session keeps showing its last known totals, marked as updating. The session in front gets its new totals first, then the other open sessions, then the rest. Each session's new totals appear as soon as they are complete, without waiting for other sessions, and the mark then goes away.

## PI-INTERACTION-126: Stats shows the session's usage readings

Users can inspect the current session's live cache reuse, token and request usage, tool outcomes, and cost breakdowns, including descendant work, from Stats on every client. Requests that Flywheel sent by itself, such as titles and learning reviews, count in the totals and also show by kind. Each reading names its scope and any missing data. Cache reuse is the share of reported input read from cache, and missing cache detail reads as unavailable, never zero. When a refresh fails, Stats keeps that session's latest reading, shows the failure, and offers Retry, and it never shows another session's reading.

## PI-INTERACTION-127: Generation speed is measured and comparable

Users can compare measured generation speed by model and reasoning effort, including descendant work, in Stats on every client. Generation speed in a session header is the current agent's own average. Generation speed counts streamed assistant text and tool arguments in comparison tokens over streaming time only, excluding reasoning, waiting, and tool execution. Output that arrives all at once has no streaming time and counts as a missing measurement. Readings name their token-count basis and missing measurements.

## PI-INTERACTION-128: Statistics account for incomplete and resumed work

Requests served without a usage report count as unmeasured, and requests whose report ended early count as partially measured. Usage that cannot be assigned to one agent stays in the workflow's exact total, and the per-agent split reads as unavailable. A resumed subagent's statistics continue from its earlier work in the same child session, excluding inactive time.

## PI-INTERACTION-129: Header statistics read calmly and precisely

Terminal header statistics, including context usage, stay neutral colored regardless of usage or session state, and only the marks of the pull request and CI readings take color. On the web client, the context reading in the session header is a ring with its percentage. Choosing the ring explains the reading and offers the view of what the session sends and compaction, without compacting at once. The total value reading adds money spent and subscription value, and choosing it shows each amount. Displayed session costs round to the nearest cent with two decimal places, and recorded costs keep full precision.

## PI-INTERACTION-232: The person chooses what the header shows

The person chooses which readings the header shows and in what order. Each project has its own choice, which every client shows at once. With a mouse, dragging a reading in the header moves it, also while the header editor is open. The open editor previews every chosen reading, with a dimmed placeholder for one with nothing to say, and a press on a reading neither runs its action nor closes the editor. By default, the header shows the project, context, money spent, subscription value, time, and token speed. An empty choice shows no readings.

## PI-INTERACTION-233: Header readings give way from the end

In a narrow header, readings show in the person's order and stop at the first that does not fit. The terminal first keeps the tabs that the person chose to always show, and the web header keeps the session's title readable. The web header holds the remaining readings behind one control. A reading with nothing to say takes no room, except in the preview while the header editor is open. The header editor says why a chosen reading does not show.

## PI-INTERACTION-234: The header can show the branch's pull request and checks

The pull request reading shows the number and review decision. The CI reading shows whether checks passed, failed, or still run, and needs no pull request. Both describe the last pushed commit of the session's branch, and choosing one opens its GitHub page. A green check marks approval and passing checks, and a red cross marks requested changes and failed checks. A merged pull request says so until newer commits are pushed, and a closed one does not show. The last reading stays through a failed refresh. Flywheel asks GitHub only in projects that show one of them.

## PI-INTERACTION-235: The person chooses how many tabs the terminal header always shows

The person sets in the header editor how many whole tabs the terminal header always shows in each project, from none up. No line separates the tabs from the readings. Readings use the remaining room. Room that the readings do not need shows more whole tabs, never part of one. With no tab shown, a small switcher names the place of the session in front and moves to the next or previous session. The header's clock keeps its width while seconds pass, so tabs do not come and go.

## PI-INTERACTION-007: The transcript stays on screen through recovery

A transcript with content never shows as empty. When Flywheel's view of a session disagrees with the runtime, it keeps showing the current transcript until the replacement arrives, then shows the newest transcript in its place. When Flywheel cannot read a session's transcript, every client says so in place of an empty transcript, and it reads the transcript again when the person opens the session again.

## PI-INTERACTION-009: A pending question docks at the prompt

The explanation stays in history. The question takes the place of the message box once, with numbered choices, a shaded recommended choice and the person's own answer last. Web shows progress across questions. Escape skips. Stale answers and skips explain why. Pending questions survive closing and restarting. Reopening restores the question, where answering continues the turn. Only after answering or skipping does it yield to nested Ask User tool results showing each question with its answer, Skipped or No answer. Long or multiline answers start below, aligned with the question, preserving lines and indentation.

## PI-INTERACTION-312: Folding a question keeps everything in reach

A question folds to one line and reopens with its picks and text intact. On the web client, folding brings the message box back with its draft, attachments, commands and model, and Interrupt while work runs, and a message sent there waits behind the question. A question that arrives while the person writes a message starts folded. In the terminal, Enter unfolds it before another Enter can answer. Terminal questions open unfolded on an empty prompt or when reopening a session. The draft and attachments survive while the question covers the message box.

## PI-INTERACTION-313: One pick answers a simple question

When an agent asks one question that takes one choice, picking a choice that needs no text sends the answer at once, by click, tap, Enter or number key. On the web client, several questions, a question that takes several choices, and an answer with text wait for an explicit send. In the terminal, a pick moves to the next question, and the last one sends.

## PI-INTERACTION-195: A question can show its choices as images

An agent's question and each of its choices can carry one image. Every client previews it in a box sized before the image loads, and activating a preview opens the full image in the viewer. The image stays visible after its source file changes or is deleted, after a restart, and with the chosen answer in history. A client that cannot show images still shows every choice as text.

## PI-INTERACTION-185: A waiting question holds its session

While a session waits on a question, nothing else reaches the agent. Notices from background work, messages from other agents, and messages that the person sends wait behind the question, and the transcript shows them after the answer in the order they arrived. An answer or a skip always reaches the agent and continues the session, whether the session is open, closed, or was restarted, and the session then shows as working. An answer to a question that an earlier release left behind later entries continues the session too.

## PI-INTERACTION-085: Ask User entries read in full in the transcript

Ask User context appears immediately before its question entry as a normal assistant transcript message, with the assistant dot and full Markdown rendering. It is not tool content or question-dock copy. On the web client, saved question titles and answers wrap within the transcript width so their full text stays visible.

## PI-INTERACTION-010: Typing anywhere goes to the prompt

A printable key pressed while no editable control or dialog has the keyboard goes to the prompt. So a slash opens the command menu and a letter starts a message from anywhere in the client. While a question covers the web message box, a number key picks its choice, and any other printable key starts the person's own answer. After a subagent in the docked panel had the keyboard, the question takes no key until the person returns to its session. Shortcuts with a modifier, space, and keys inside an editable control or an open sheet stay where they landed.

## PI-INTERACTION-011: The transcript follows new output until the user leaves the bottom

On every client the transcript stays pinned to its newest output while the user is at the bottom. Scrolling away works at once, also while new output arrives: the first movement up stops the following, and nothing pulls the view back. It shows one control above the prompt that offers the latest output, or counts new messages once any arrive. Activating it returns to the bottom and resumes following, also after paging back past the live end. Wheel input over this control still scrolls the transcript.

## PI-INTERACTION-089: The prompt floats over the transcript

The prompt floats over the transcript rather than ending it. At the bottom the newest output sits clear above the prompt. Scrolled up, the transcript continues beneath the prompt to the bottom edge, dimmed toward the page colour. On the web client, a blank text line separates the live activity status from the prompt.

## PI-INTERACTION-012: An unused new session goes away when another session opens

An unused new session holds no message, draft, name, or shell command from the person. When the person opens another session from it, it goes away in every client and leaves no row. It stays while another client shows it. New session adds no second one to an unused session that is in front. A new session with a draft or content stays. When another client removes an unused session in which this client holds a draft, the draft appears in the next new session here.

## PI-INTERACTION-209: Terminal spinners align with their text

Terminal spinners stay vertically centered beside the text throughout each rotation.

## PI-INTERACTION-013: Session indicators distinguish lifecycle and activity

A session appears active in tab and session indicators while Flywheel owes work for it, including while its parent agent waits for running background commands, subagents, or workflows. It appears idle only after Flywheel yields the turn to the user.

## PI-INTERACTION-301: A session row shows one mark

A session row shows at most one mark. The first matching mark wins: ? for a question, ✓ for an unread answer, ! for an error, a moving spinner for work, then a star for a pin. The terminal list reserves one space for the mark before aligned titles, which stays empty otherwise, even for active sessions. Web titles align without reserved space. In Needs you and Working, a mark precedes the second line's text, after any elbow and unread dot. Other marks precede the time. Rows on the web Working card show no spinner.

## PI-INTERACTION-105: A session's prompt shows its activity in every view

A session's prompt shows that session's current activity through the same status display in a tab, a nested subagent viewer, or a workflow's agent view.

## PI-INTERACTION-014: Notifications show when they were raised

Every notification shows the date and 24-hour time it was raised, to the minute, in the user's local time, on the terminal and web clients alike.

## PI-INTERACTION-015: Notifications remain available after recovery

Notification toasts and the notification list stay consistent. Condition recovery does not remove a notification: when a notification's condition clears, the notification, and any toast already shown, stays and is marked resolved. A notification remains available for 48 hours after it was raised unless it is dismissed first. If the condition comes back, it shows as a new notification.

## PI-INTERACTION-016: A new session's card names the commands that change it

The terminal's welcome card shows the model with its command, or how to connect a provider when none can serve, the project and the current branch when there is one. The web card omits these facts because the header and prompt show them. Both clients show the profile with the profile command when more than one exists. On the web card, tapping a command opens the matching sheet. While no provider can serve, the web prompt offers to connect or reconnect one where it otherwise names the model.

## PI-INTERACTION-113: A session's card shows the backend's version and optional build

The card shows the currently connected backend's version, including at the top of an existing session after an in-place backend update. A Show build setting, off by default, adds the backend's eight-character build identifier beside the version, as in "(v0.0.10 build 3029f1ab)". The identifier names the running build or source snapshot, and the display says "build unavailable" when the backend cannot identify its build. Version, build, and visibility update in existing cards without reopening the session.

## PI-INTERACTION-017: The web command menu opens on settings in expected-use order and shows commands to typing

On the web client a bare slash opens a menu of settings and frequent actions in one expected-use order that Flywheel ships, most-used settings first. Each setting that changes one value in place appears there with its control, and the menu lists no other slash command or skill. Typing after the slash searches that menu and the full command catalog by name and description. Picking an entry puts it in the composer. A line under the menu counts the available commands. That line and the Commands row open a sheet of the whole catalog in menu order, with descriptions.

## PI-INTERACTION-083: The terminal command menu ranks commands by account-wide use

The terminal's command menu ranks commands by how often the person used each one. Command use counts cover the whole account, and no client shows them.

## PI-INTERACTION-018: Links remain one interactive target

All links act as one interactive target, no matter how long they are: hovering any row highlights the whole link.

## PI-INTERACTION-019: The model in use is always in view

Every client keeps the displayed conversation's model and effort in view beside its message box. The reading and its model controls name that conversation's serving choice, and in an agent view they name that agent, never its parent session. The prompt reading, the web model sheet, and Effort in every client's command menu all edit that one choice for the transcript in view, whether a session, a subagent, or a workflow agent. A model edit in an agent view changes only that agent.

## PI-INTERACTION-020: Context shows progress toward compaction

The context control shows progress toward the token count at which automatic compaction will run for that session. When compaction is off or cannot run for the session, it shows the share of the context window. Every client counts what is used, never what remains, also in the command panel and Status. The details state the tokens used and when the session compacts by itself. They offer a view of what the session sends and a Compact now action, without starting compaction. Counts use the active model's token units. Context growth does not prompt users to start a new session.

## PI-INTERACTION-106: Context counts reflect what the model receives

Context counts describe the content sent to the model, not omitted history or encoded transport data. The compaction report shows independent counts for the context before and after the reset. For Copilot models that models.dev describes, context capacity comes from that catalog rather than the window Copilot advertises.

## PI-INTERACTION-253: A person can see what a session sends

On every client, a command opens one view of the session's latest model request, and the context details offer it. It groups the system prompt, tools, instruction files, messages that Flywheel added, and the conversation, each with its estimated size. The sizes add up to the context reading. Groups start closed, and opening a part shows its text. A built-in section shows its name and the setting that turns it off, or why it has none (PI-CAP-036). A prompt that an earlier release recorded shows its parts by label only. The view names each part whose text was not kept.

## PI-INTERACTION-021: Action buttons have consistent affordances

Ordinary terminal action buttons have consistent padding, readable default styling, and visible hover and keyboard-focus feedback. Terminal prompt-bar controls share the context control's subtle background highlight on hover, and their clickable areas include the adjacent spacing without changing the bar's layout. Review opens Review, and New, Close tab, Switch, and Sessions perform their displayed actions. The tab-close control reads "close tab", never plain "close". Dots separate terminal header readings. Short border segments separate labels in the prompt frame.

## PI-INTERACTION-306: Control labels stay unselected

Clicking a terminal button, tab, or header control does not select its label.

## PI-INTERACTION-022: Workflows belong to their parent session

Every workflow belongs to the session whose agent launches it, including a headless session, and clients offer no direct workflow launch. A workflow is not a session, but each agent attempt that starts has its own conversation directly under the session that launched the workflow. Earlier workflows stay reachable from the parent session with their history and statistics intact, and a completed or canceled workflow is read-only. A new assignment may use a completed agent's conversation separately. It never changes the workflow or its results. Unfinished follow-up input waits in the parent for the person to continue it explicitly.

## PI-INTERACTION-087: A workflow's launch call waits for its result

A workflow's launching call stays pending while the workflow runs or has interrupted work that can continue. Completion and Cancel resolve that call and deliver the result to the parent once.

## PI-INTERACTION-088: Deleting a session deletes the work it owns

Deleting a session stops and deletes its workflows, their agents, and its subagents, including nested descendants and workflows whose agents have not started. Independent forks remain intact, and their subagent and workflow cards lose only the link to the deleted run. Every deletion removes what was deleted and the work it owned from every client.

## PI-INTERACTION-228: A deleted session is erased from the disk

Flywheel permanently erases the recorded conversation and work of a deleted session, its subagents, and its workflows from the project's database, and nothing can read them again. The copies that Flywheel kept of their work on cloud machines are erased too. This starts by itself the next time the project runs no work, and it covers sessions deleted in earlier releases. A subagent or workflow deleted on its own is erased with its session, so the session's totals stay right. Reported papercuts and the history of memories and skills stay.

## PI-INTERACTION-229: A Flywheel source checkout keeps deleted sessions

In a project that is a checkout of Flywheel's own source, a deleted session leaves every client, but its recorded conversation stays in the project's database, where the events search command can read it. Every Flywheel build follows this rule.

## PI-INTERACTION-231: A session in an unsupported old format is deleted

Flywheel deletes a session, with its subagents and workflows, when its saved format is older than Flywheel still supports.

## PI-INTERACTION-023: A session can fork without changing its source

Running the fork command in a session copies its committed active conversation branch, as the session reads it, and its current checkpoint into an independent paused session. A tool call still running at the branch's end stays out of the copy, so it never blocks the fork. The source stays unchanged. The copy gets a distinct derived title and opens as the current session, in a new tab in the terminal. Its subagent and workflow cards keep what they showed at the fork, and unfinished work reads as interrupted. They control nothing, and open their run only while it exists.

## PI-INTERACTION-024: Submitted messages appear immediately

Submitting a message in a session on any client shows it at once as queued, also while its session still opens, and runtime output replaces that entry without a duplicate. A message sent while the connection is down, or dropped before the runtime confirms it, stays queued and is delivered once, in order, when the connection returns. A waiting message stays queued across client reloads, restarts, and self-updates. A message that the runtime refuses, or whose arrival a fault other than a lost connection leaves unknown, stays visible with the reason and can be recalled for editing and resubmission.

## PI-INTERACTION-123: Up recalls an unread queued message for editing

Up on an empty first row recalls the latest unread queued message, in the terminal's session view and subagent viewer and on the web, and keeps what the person typed. A recall that Flywheel cannot complete keeps the message queued. A message still being sent or waiting for the connection cannot be edited and shows no Edit control. Up on such a message, in the terminal and on the web, keeps it queued and says that Flywheel is still sending it.

## PI-INTERACTION-227: A recall is all or nothing

A recalled message leaves the transcript at the same moment that its text returns to the prompt. When the agent already has the message, the prompt stays as it is and Flywheel says so. Up never answers a recall with prompt history, which would offer the text of a sent message. For a moment after the agent reads a queued message, the first Up says that the agent has it, and the next Up opens history. A message shows as queued until the agent reads that message.

## PI-INTERACTION-124: A message that starts a session is never sent twice

A message sent while no session is open starts a new session, and Flywheel never resends it by itself. If the connection drops before the runtime confirms the new session, Flywheel says that the session did not start, and the message can be recalled for editing. Sending it again can leave an earlier session beside the new one. The first message in a session that New session or ctrl+n opened waits and is resent like any other.

## PI-INTERACTION-125: A message sent during a turn reaches the agent at the next safe handoff

A message sent while the agent works reaches it at the next safe handoff, without waiting for the turn to end. Detaching a foreground command makes that handoff available at once. If the runtime stops before the agent reads the message, the message stays in the session and is delivered once, in order, when work continues.

## PI-INTERACTION-025: The web transcript reads in a centred column

On the web client the transcript reads in one centred column of comfortable line length, and the prompt matches its width. A pane wider than the column shows empty space on both sides of it; a narrower pane, such as a phone's, fills its width. Every transcript block shares the column's width. While a workspace panel is docked beside the transcript (PI-INTERACTION-056), the column centres in the space that remains.

## PI-INTERACTION-026: The session list is furniture the user arranges

On a web pane wide enough to show the session list beside the transcript, the user can resize the list by dragging its edge. A toolbar button or Mod+B folds it away and back. The list keeps its width and fold state in that browser. With the list folded, the toolbar title opens the list, as it does on a narrow pane.

## PI-INTERACTION-027: The web client answers a small set of chords from anywhere

On the web client, Mod+K opens the session list with its search ready to type into on a keyboard-and-mouse device. Mod+B folds the session list on a wide pane. Mod+Slash opens a sheet that lists every key the client answers, including the composer's own. Mod is the platform's command key. The command menu also offers the shortcuts sheet by name.

## PI-INTERACTION-028: Messages and code blocks can be copied on the web client

Where there is a pointer, every message on the web client has a Copy control at its top right that copies its source text and takes no line of its own. On a touch device, dragging the transcript to the left reveals a Copy control beside each message until the person drags back or taps the transcript. Every fenced code block has its own Copy control that copies the code alone. A copy that succeeds says so briefly on the control it came from.

## PI-INTERACTION-244: A copy says where the text went

In the terminal, a copy notice says only what Flywheel knows: that the text is on the clipboard, that it is in the tmux buffer, or that the terminal program was asked to take it. When no way to copy exists, the notice says that nothing was copied.

## PI-INTERACTION-265: Command notices name the next step

A command with nothing to do says so plainly, never as a failure. A command without its required words shows one short next step, not a manual.

## PI-INTERACTION-250: One command copies the last answer or a code block

On every client, the copy command copies the source text of the last answer in the session in front. With a number, it copies only that code block of the answer, counted from the top. After a copy of an answer with code blocks, the notice says how to copy one of them. A number that the answer does not have copies nothing and says which numbers exist.

## PI-INTERACTION-122: Transcript rows show when they started and how long they ran on the web client

The web client shows when each message, tool call and group started, including the date for earlier days. Rows show elapsed time while running and duration when settled, including background work. A running subagent's line shows its elapsed and start times on hover or touch. Expanded tool groups keep their start time visible. Otherwise the time appears on hover at the right without a separate line. On touch screens, the drag that reveals Copy also reveals the times.

## PI-INTERACTION-029: Words in any transcript can be found and opened

On the web client, Mod+F or the command menu opens a search of the current session or every session in the project. The search covers people's and the agent's words and tool results, as recorded, also while a session works. Each hit, ranked by relevance, shows the speaker, the matching words in context, and in project scope the session's title. Opening a hit lands its session's transcript on the block that holds it and briefly marks that block. The search stays open with the next hit one key away.

## PI-INTERACTION-179: Every client finds text anywhere in the current transcript

On every client, Find can match every occurrence of text or a regular expression in the whole current transcript, including offscreen, unloaded, and collapsed content. The bar offers case matching and a match count. Next and previous go to the match and highlight it. In the terminal, Ctrl+F or the find command opens the bar.

## PI-INTERACTION-178: The session list search finds a session by what was said in it

On every client, typing finds sessions whose title, short title, or id has a word starting with each typed word. Below those, sessions with a person or agent message containing every typed word appear best first, each with the matching words and when the session was last active. Where the session stands shows below, unless that line already holds the matching words. Opening a row lands on the best match and briefly marks it. Across projects, messages match in projects with an open tab, and one row searches the others.

## PI-INTERACTION-180: Typing in the terminal session list always searches

In the terminal session list, letters always go to the search box. Each row action uses ctrl with a letter, works while the box has text, and the footer names it.

## PI-INTERACTION-190: Session list actions are never hidden for space

On every client, the session list shows every action a row offers, and the user can see each action's name and, in the terminal, its key. A narrow layout shortens the names and then wraps them onto more lines. It never drops or cuts an action. In the terminal, the shortcuts list also names every key of the Sessions drawer.

## PI-INTERACTION-192: Terminal key hints are never cut

In the terminal, every key hint line shortens its names and then wraps whole hints onto more lines. It never cuts a hint. This covers modal footers, the workflow card footer, and every other hint line. The one exception is the one-line hint bar under the prompt. It drops whole hints when the line has no room. The shortcuts list names every hint that it can drop.

## PI-INTERACTION-030: Files are mentioned from a picker on every client

In a message, typing an at sign lists matching project files and folders, best match first. It never offers ignored files, Flywheel's own state, or the repository's object store. Enter, Tab, or a click inserts a mention: an at sign and the file's project-relative path, quoted when it holds a space, then a space. The agent reads exactly that file. A bare at sign lists the top level, folders first. Picking a folder inserts its mention with a closing slash and lists the folder's contents. Escape closes the list and leaves what was typed.

## PI-INTERACTION-130: Web menus start a file mention

On the web client, choosing mention from the plus menu or the command menu opens the same file list as typing an at sign. In the editor, the mention row of the plus menu opens the editor's own file picker instead.

## PI-INTERACTION-031: Files and photos attach to a message on every client

On the web client, files or photos chosen from the plus control, pasted into the composer, or dropped onto it attach to the next message as removable chips until sent. The terminal attaches a pasted clipboard image, dragged or pasted local image paths, and files from the attach command the same way. The model sees an attached image as an image and a text file as its text and name. A message may have attachments and no text. A file of another kind or over the size limit is refused with a notice naming the file and what is accepted.

## PI-INTERACTION-120: A terminal image attachment shows at once and sends complete

In the terminal, each dragged image path shows its own numbered image marker at once, never the path first. Enter waits for an image that is still loading and then sends the complete message once. If loading fails, a notice says so and the draft stays, with no empty image or filename sent.

## PI-INTERACTION-121: Attached images preview in the transcript and open full size

Queued and sent messages show one marker per attachment and preview attached images below their text, also when the session is reopened. Each preview keeps its proportions within a bounded area smaller than the viewport. Activating a preview opens the full-resolution image in a viewer that fits, zooms, and scrolls, and closing the viewer returns to the session. On a touch screen, a pinch in the viewer zooms the image around the fingers, never the page. Images behind an open modal do not show through its opaque background.

## PI-INTERACTION-032: Thinking progress stays honest

While a model thinks, every client shows elapsed thinking time and any live output progress the provider exposes. None presents a placeholder as a measured token count. The token count that rises beside the activity shows the person that the model works and has not stalled. When thinking is visible, its muted preview reads Thinking while running and Thought when finished.

## PI-INTERACTION-033: Overflowing terminal tabs follow horizontal scrolling

While the pointer is over the terminal header's tab bar, horizontal mouse or trackpad scrolling moves an overflowing tab bar one tab at a time in the scroll direction. Scrolling elsewhere does not move the tabs, and the overflow arrows remain available.

## PI-INTERACTION-034: Provider progress updates read as assistant messages

When a supported model provides a user-facing progress update, every client shows it as ordinary assistant text in transcript order while work continues. The update remains visible when the session is reopened. It does not count as a final answer or stop tool work. Private reasoning remains hidden.

## PI-INTERACTION-035: Agent work never blocks interaction

Flywheel keeps typing, rendering, navigation, session and tab controls, Stop and Cancel, and connection liveness responsive while agents, tools, searches, indexing, builds, and tests run.

## PI-INTERACTION-239: An interrupt comes before all other work

An interrupt comes before all other work. It cuts the work at once, and every client shows it at the cut, before it is saved, however busy the project or the machine is.

## PI-INTERACTION-036: A recovered connection is invisible and a lost one is explained

A dropped connection to the runtime that recovers is invisible: nothing is announced, and the transcript and composer stay in place while output that arrived meanwhile appears. When recovery fails, one notice says in plain words what is wrong and what to do about it, and the notice disappears on its own once the runtime answers again.

## PI-INTERACTION-047: A background service that keeps stopping shows a warning

When the background service stops within a minute of serving, more than once in a row, every client that is attached to it or that starts it shows one warning while it serves again. The warning names the last cause and says that Flywheel starts the service again and that open sessions continue when it starts. The warning adds no control, asks nothing, and never blocks input, and it disappears on its own once the service has served for a minute. One such stop that recovers shows nothing.

## PI-INTERACTION-303: A broken macOS file-event service shows a warning

On macOS, when the system's file-event service holds more than 1 GB of memory, Flywheel shows one warning that names the problem and the command that restarts the service. The warning clears when the service recovers.

## PI-INTERACTION-117: Failed session restores are explained

When Flywheel cannot restore a project's sessions after its process stops, every client says so until a later restore succeeds. The message gives the cause in plain words when one is known, such as commands that did not stop or history that could not be repaired.

## PI-INTERACTION-118: Service start failures are explained

When the background service cannot start for a cause that the kill command alone does not fix, every client that starts it shows that cause and its own remedy. The terminal keeps trying until the cause is gone.

## PI-INTERACTION-037: The agents list shows a session's background work

Each session has one list of its subagents, workflows and commands, including those a script started. The Agents tab holds the subagents and workflows, and the Commands tab holds the commands. Neither the list nor its counts include scripts. A subagent or workflow that another child started shows under that child, joined to it by a line. A workflow is one row and its agents have no rows of their own. The list includes work outside the loaded part of the transcript and work that finished before Flywheel restarted.

## PI-INTERACTION-316: The Agents tab shows what needs attention

The Agents tab is a chat overview even when only a question or pull request is present. It opens the next pending question. It lists the pull requests that the chat or its delegated work opened, directly below the working agents. A pull request that is only mentioned, or that only shares the branch, is never listed.

## PI-INTERACTION-317: Watching shows what a chat will do later

Watching in Agents shows each watch, its owner, status, instructions and stopping condition. A waiting watch does not count as a working agent. The person may pause, resume, edit or stop it. A paused watch checks nothing and starts no assignment. Resume checks current state. Deleting the chat stops its watches. The project setting Monitor PRs until offers Green by default or Merged for new watches. An explicit stopping condition takes precedence. Monitoring never grants permission to merge.

## PI-INTERACTION-092: The agents list groups agents by their state

The Agents tab groups its rows under Working, Failed, Unfinished and Finished, and hides an empty group. Working holds agents that run or wait on their parent. Unfinished holds interrupted and partial agents, which can resume. Finished holds completed and canceled agents, newest first, and a long Finished group shows its newest agents with a control that shows the rest. A child stays under its parent, and both stand in the first of these groups that either one belongs to.

## PI-INTERACTION-336: A finished agent's row shows its result

In the agents list, the row of a finished subagent shows the first line of its result under its name, in at most two lines. The name is the brightest text of the row, the result is dimmer, and the type, time and model are the dimmest. All three stay readable in every theme.

## PI-INTERACTION-327: The Commands tab shows running commands first

The Commands tab groups its rows under Working and Finished, with the headings and counts of the Agents tab, and hides an empty group. Working holds the running commands in start order. Finished holds every command that ended, in any way, newest first, and each row states its own outcome. A command that ends moves to Finished with its open output, and the highlight or the focus stays on it. In the terminal, a long list ends with a control that shows the older commands.

## PI-INTERACTION-314: The open session counts working agents

The web header and the terminal prompt bar show how many agents work, including nested and waiting agents, never commands. Choosing the count opens the list on Agents. The control stays visible while the session has agents, without a number when none work, regardless of the chosen readings or whether a prompt shows. In the terminal it sits before the model name at the top of the prompt bar. While commands run, their own count directly after it opens Commands. The terminal shows “Waiting” for the model and “Waiting on work” for background work. Reply waits keep their own labels.

## PI-INTERACTION-332: A terminal tab switch shows current work counts at once

The terminal keeps the counts of working agents and running commands current for every open tab, also while another tab or another open project is in front. Switching to a tab shows its own counts at once. After the terminal starts or reconnects, it reads the session in front without waiting for the tabs behind it. A project that is not open in the terminal is not opened to count its work.

## PI-INTERACTION-311: The agents list opens where the person left it

The background command opens the agents list on every client, and the web command menu offers it while the session has agents or commands. The list opens on Agents the first time, then on the tab that the person used last on that client. Changing the tab keeps the rows, the selection and the open output of each tab.

## PI-INTERACTION-093: Rows in the agents list show progress and outcome

An agent's row names its kind, and a subagent's row names its model and effort, also after it finished. A workflow's row states how many of its agents are done of all and how many failed, and names the agents that run. An agent that does not run shows its state in words or how long it ran. A finished command shows its exit status and how long it ran, or only that it ended when Flywheel did not record its end. Titles of failed and finished agents are not dimmed.

## PI-INTERACTION-176: The agents list shows its rows at once

Opening the agents list of the session a person views shows its rows at once, and the rows change in place while the list is open.

## PI-INTERACTION-094: A row opens its agent or finds its command

Choosing an agent's row opens the subagent in its viewer or the workflow's full-size card. Show in conversation, in the row's menu or with a key in the terminal, shows the agent's card and closes a list that covers the conversation. Choosing a command's row shows its card the same way. The card appears at once in the middle of the transcript view, or from its top when it is taller than the view. A nested row shows the card of the child that contains it. In the terminal, the card's background stays highlighted for three seconds.

## PI-INTERACTION-095: A row in the agents list controls its work

On the web client, an agent row's menu offers Interrupt, Resume and Cancel as the agent's state admits, and a running command's row offers Stop. In the terminal, the x key cancels the selected agent or stops the selected command, and the opened agent offers the rest. Every client asks for confirmation before it cancels a child, because a canceled child is final.

## PI-INTERACTION-096: Command output expands in the list

Commands in the agents list start with their output collapsed. Each running command can show or hide its recent live output directly under it, independently of other commands. In the terminal, select it with the arrow keys and press Space. A command that ends keeps its open output until the person hides it.

## PI-INTERACTION-038: Kill progress distinguishes planned and completed work

The kill command labels the processes it plans to stop before shutdown starts and confirms the result only after cleanup finishes.

## PI-INTERACTION-046: Kill stops only the account home it runs in

The kill command stops only the Flywheel processes of the account home it runs in. It leaves a process whose account home it cannot prove running and names it. The kill command with the installed or the dev argument stops only installed builds or only source runs, and leaves the other kind running. The kill command with the all argument stops every Flywheel process on the machine.

## PI-INTERACTION-039: Web session IDs can be copied

On Windows, Linux, macOS, Android, and iOS, a user can copy the current web session ID from the command menu and any web session ID from that session's list actions. Copy works with a pointer, keyboard, or touch and confirms whether it succeeded.

## PI-INTERACTION-040: Session navigation lists no subagents or workflows

Session navigation lists sessions only. The terminal session picker, the web session list, tabs, and their counts never show a subagent, an agent of a workflow, or a workflow. A workflow is not a session. A person reaches a subagent or workflow from its card in the parent's transcript or from the session's agents list.

## PI-INTERACTION-041: Generated tab titles use title case

Automatically generated tab titles capitalize the first letter of every word. Their longer session titles keep natural sentence casing. A generated session title has at most 46 characters, so that it fits one line of the terminal session list beside an unread mark and a date. A longer title ends in … there.

People can edit a session's title and its shorter terminal tab title independently. A tab title has at most 14 characters. A generated one ends at a whole word, unless its first word alone is too long.

## PI-INTERACTION-042: An open session is always served

A session open in a tab is always served. After a runtime restart it returns on its own, continuing work that was running and preserving waits and deliberate interruptions. If its runner cannot start, as when its auth profile is gone, the tab stays open. The transcript shows one failure notice until the next successful start. The next activation or message retries, and a message sent meanwhile stays in the conversation. Escape in an idle message prompt with no question does nothing.

## PI-INTERACTION-043: A session's turn is interrupted, never stopped

A running turn of a session has one way to stop, which is interrupt, and a session offers no terminal stop. Every surface's control interrupts the turn, and so does Escape in the message prompt when no question waits. Interrupting cuts the turn at once, including a tool call or a wait that it is in, keeps everything already committed, and leaves the session idle. Subagents, workflows, background commands, and background scripts that the turn started keep running. Each subagent and workflow has its own Cancel, and each command has its own Stop. Only the agent stops a background script.

## PI-INTERACTION-331: An interrupted session works while its agents work

An interrupted session stays listed under Working while a subagent or a workflow that it started still works. Every session list, tab and command that says which sessions work follows this. Its row says what those agents do now, and the session offers Resume, not Interrupt. It leaves Working when the last of them ends or a person interrupts it, and returns when a Resume continues that agent. Background commands and waits for a reply alone do not keep an interrupted session under Working. A session that needs the person stays under Needs you.

## PI-INTERACTION-101: Interrupted work says who interrupted it

An interrupted session shows whether a person, its parent, Flywheel, or an unexpected exit interrupted it. It reads Interrupted, Interrupted by the parent, Interrupted by Flywheel, or Interrupted by an unexpected exit. Continued work reads Resumed, and no surface calls interrupted work paused.

## PI-INTERACTION-102: Running work resumes after an exit, deliberate interruptions wait

A deliberate interruption waits for the person. An interrupted session stays idle and holds notifications and messages from other agents until the person resumes or sends a message. The person's latest decision wins. When Flywheel exits, crashes, or restarts during work, the next runtime continues that work automatically, even without an open client. Questions, background waits, and capacity waits keep their wake conditions. If a session or subagent crashes again before making progress, it waits for Resume.

## PI-INTERACTION-103: Resume continues an interrupted turn

An interrupted turn is always resumable, also after an unexpected exit, which the transcript shows where it happened. Resume continues the turn from where it stopped without a new message and never runs a finished tool call again, including a finished call of a script. A message typed while the turn ran is delivered as its continuation. In the terminal, Resume is a key hint beside the other session keys, and the status area shows no session controls.

## PI-INTERACTION-104: A new message after an interrupt starts a fresh turn

Sending a new message to an interrupted session starts a fresh turn instead of resuming the old one. That message withdraws any approval that the person gave during the interrupted turn and that the turn did not use, such as approval of a workflow launch, so the agent asks again. Resume keeps those approvals.

## PI-INTERACTION-044: A workflow can be interrupted and resumed without a message

Interrupt stops the agents it names at once: from an agent view, that agent alone, and from the card's header, every running agent. The person and the workflow's parent agent can each interrupt and resume a workflow, but the parent never resumes a workflow that a person interrupted. Resume continues each interrupted agent without a new message and without starting its phase again, also after an unexpected exit or a planned replacement. When a workflow's saved progress is damaged and its request is still readable, its card offers Restart, which runs the workflow again from that request.

## PI-INTERACTION-240: An interrupted workflow starts no further agent

After an Interrupt from the card's header, no further agent of the workflow starts until a Resume of the workflow or a person's message to it. This also holds after a restart. An Interrupt of one agent stops only that agent.

## PI-INTERACTION-114: An interrupted workflow waits for a module it needs

While a module that a workflow needs is off, Resume says which module is off and how to turn it on. A message that the person sends to an interrupted agent meanwhile stays in its agent view, marked as waiting. Once the module is on, the agent continues with that message, and the person does not send it again.

## PI-INTERACTION-115: Cancel ends a workflow for good

Cancel ends a workflow for good and resolves the parent's call as stopped. A canceled workflow is final and read-only, and no surface or tool offers Resume for it. Interrupt stops a workflow that may continue, and a failed workflow stays resumable until it is canceled. The parent's result includes the last handoff written before the Cancel, as a record of finished work and not as a request to continue. An agent view has no Cancel for its agent alone.

## PI-INTERACTION-116: Escape and Back in a workflow's views

In the terminal, Escape in a workflow's views goes back one level and never interrupts: from an agent view to where it opened, and from the full-size card to the session. Close returns to the session. On the web client, Escape in an agent view's composer interrupts only that agent and does nothing while the agent is parked or finished. On the web client, the full-size card has no Escape action, and the Back control and the browser back gesture go back one level. Opening a message under the card leaves it, and Back returns to it.

## PI-INTERACTION-051: A workflow shows its whole plan on its card

In the terminal and on the web client, the parent session shows every workflow it launched as a card in its transcript. A workflow has no transcript of its own, so its card alone shows its plan and progress. Each agent opens in an agent view. Opening the card from its header, the agents list, or a link shows it full-size, with no composer. On a phone, the full-size card is the workflow's screen. The card's height is final from its first frame. Only run progress, the person's choices, and a change of the pane's width change it.

## PI-INTERACTION-161: A workflow card names each phase and round of its plan

From launch, the card lists every phase that the workflow can reach, in run order, by its short id. Pointing at a phase shows its longer name. Each stream phase and each repeat round shows as its own phase, and each later round carries its number, such as "verify · round 2". A phase that repairs what a check found belongs to the round of the check that it leads to. A phase that may not run reads "if needed" until an earlier phase decides, and a phase that the workflow can no longer reach reads skipped.

## PI-INTERACTION-267: A section groups related workflow phases

A workflow can group consecutive phases under a lowercase section heading. Workflow cards and model settings show the heading once above its visible members. A section changes no work, progress count, control, or model choice.

## PI-INTERACTION-162: Workflow progress reads as chits and a count

Equal chits show each agent’s state by color, then a count of agents that finished well. A failed agent never reads as done. A phase with an unknown list shows no chits and counts as one unit until the list arrives. Each repeat round adds its units. While the run goes on, an agent held by its own interrupt counts as interrupted on the plan bar, its phase line, and the agent view. When agents outnumber a phase's chit slots, its chits fill in proportion with at least one per present state, and the exact count follows.

## PI-INTERACTION-163: Phase and agent lines show state, name, and time

Each phase line shows its glyph, short id, status and active time. Workflow clocks pause during interruptions. Expandable phases retain chits and show fold state without repeating visible names. A single agent's phase shows its sentence without chits. Running or interrupted phases show agents on continuous rails. Items use labels, adding keys for duplicates, or fall back to keys or agent ids. Shared execution labels appear once per phase when known for all running agents, independently of models. Otherwise known labels stay on individual agents. Machine waits stay with their agents.

## PI-INTERACTION-164: A workflow line says what its agent or phase did

A running agent's status column reads Thinking or Generating from the first output of a response, else its newest call. Before the agent starts, it reads what the agent waits for, and "interrupted" while an interrupt holds it. Once the agent settles, it reads the first sentence of its handoff summary, or why it failed or was skipped. When every agent of a phase settles, the phase folds to one line that says what it did and keeps each failed agent visible under it. A phase over an empty list reads zero targets and has no chits and no agent.

## PI-INTERACTION-165: A running call matches its agent's tool row

A workflow or subagent line shows the newest visible call with the same tool label and summary or subject as the agent's own row. In the terminal, the tool label uses the tool color and the summary uses normal text.

## PI-INTERACTION-166: The inline workflow card stays compact

The inline card opens with the plan bar and caps how many phase and agent lines it shows, folding finished and later phases into counting lines. It shows failed agents first, then interrupted ones, then the longest running, and counts the rest by state on one line. Selecting a phase expands or folds its agents until the person changes that choice, and selecting a counting line lists every agent of that phase in place.

## PI-INTERACTION-266: A workflow card keeps its names whole on a phone

On a phone, a workflow card gives each phase and agent name its own row with the time, and the model in the space between. When space is short, the model is cut first and the name last. One line below says what the agent or phase does or did, and is cut when it does not fit. Phases of the inline card that have not started share one line that names them in order. Indentation, not rails, shows which agents belong to a phase.

## PI-INTERACTION-167: The full-size workflow card shows every agent

The full-size card shows every phase and every agent of an expanded phase in item order, scrolls, and pins the plan bar at its foot. Both card sizes show shared model and effort once per phase or individual models in an aligned cool gray column. Its agent lines add the persona and brief wherever the agents of a phase differ in them. Its lines take the whole width of its frame, so a summary is cut only once the line is full.

## PI-INTERACTION-168: A workflow card shows coverage and join results on settled lines

A settled phase's line and the plan bar show a survey's coverage in the same words, such as "Coverage: required 7 of 9, 2 unsurveyed". A workflow that completes with incomplete coverage keeps its completed status, and its card names the coverage beside it. A settled join's line states its result count or outcome, including duplicates removed and failures only when present. Each round's settled line names its round and, when the repeat stopped there, why it stopped.

## PI-INTERACTION-169: A workflow card's header names the run and holds its controls

Every surface names the run by its launch title or, failing that, the workflow's name. It shows active time in whole seconds from the first second and, at full size, the cost. At both sizes it shows the state of a run that is not running, and Interrupt, Resume, or Restart as the run admits. It also shows Open on the inline card, and Cancel while the run is not final. A narrow header shortens the name, then the state, but keeps the time and keeps every control reachable from its action menu.

## PI-INTERACTION-191: A workflow card states its run's current state

On every client, a workflow card in the session that launched the run states the run's current state, wherever the card sits in the transcript. No failed or interrupted display outlives a Resume there.

## PI-INTERACTION-236: A running workflow card stays current while its session is out of view

After the person has opened a session on a client, its running workflow cards keep updating while the person looks at another session. On return, each card shows its current plan, activity, models, and controls at once, and never empties first. A workflow that starts while its session is out of view shows the same way. After a lost connection, a card shows its last state until its current state replaces it in place.

## PI-INTERACTION-175: A workflow card hides inner tool calls and flags a changed or damaged run

The card shows no tool calls from inside the workflow. One notice line at the card's top says when the workflow's definition changed or its saved progress is damaged.

## PI-INTERACTION-170: Selecting a workflow agent opens it and follows its item

On either card, selecting a started agent replaces the open agent view. Selecting a pending agent opens workflow model settings at its declaration (PI-MODEL-042). The view of a running or interrupted stream agent follows its item into each later phase as its agent starts, never backward. Selecting an agent by hand, or opening a settled agent, keeps the view there. The card counts each logical agent once and opens its latest run. Earlier runs remain available as history without affecting progress or the Next agent order.

## PI-INTERACTION-171: The agent view's header separates the workflow from the agent

In the terminal and on a wide web pane, the agent view's header has a workflow band with a back control that names its destination, the workflow's name and progress, then a rule. Below the rule, the agent line names the phase, the same agent label as the card, persona, brief unless the agent is named after it, model, and effort. The line's right end shows the agent's state, elapsed time, and own Interrupt or Resume, which act on that agent alone. No line lists the agent's siblings. The Next agent control shows the open agent's place in its phase.

## PI-INTERACTION-304: A narrow web agent view keeps only the session header

On a narrow web pane, the agent view has only the session header, with the agent's name and a back control. Its More menu holds the workflow's name and progress, which open the full-size card, the previous, next and earlier agent controls, and the phase, persona, state and time.

## PI-INTERACTION-172: Workflow lines give way on narrow screens without losing what matters

Workflow surface text is never cut while its line has room, and the workflow's name takes the free space. A narrow line drops its least needed parts one at a time, only while it has no room. It never drops the way back, a name, the count, the state, or a control. In the terminal and on a wide web pane, a band too narrow for one line moves the progress to a second line, and a web agent line wraps at a part instead of cutting. Phase and agent names each have their own color, never a state's color.

## PI-INTERACTION-173: An agent view shows the agent's brief and takes its messages

The agent's transcript opens with one closed line for the brief that it received, labeled Brief, with the source phase if it carries a handoff. The agent's state reads in the words of its line on the card, so a running agent never reads as interrupted. While the agent runs or waits, the view offers a words-only composer whose placeholder names the item or agent that its message reaches, and a finished agent shows no composer.

## PI-INTERACTION-263: A failed agent's view says why it failed

After the last row of a failed agent's transcript, its view states the whole reason in plain words, in the error color. The provider's own text, when it gave one, stands below in a muted color. An agent that failed before it had a transcript shows the same words in its place. The text wraps at any width and moves no row above it.

## PI-INTERACTION-174: Workflow surfaces answer the keyboard

In the terminal, the full-size card selects with Up and Down, opens agents with Enter, expands and folds phases with Enter, Right, and Left, and scrolls by page. With an empty composer, Left leaves an agent view. Tab and Shift+Tab cycle agents in run order unless Tab completes a suggestion. On the web client, the full-size card's list answers the arrow keys, Home, End, and Enter. Outside a text field, brackets open the previous and next agent. The back control looks and acts as a button with hover and keyboard-focus feedback. The keyboard shortcuts sheet lists them all.

## PI-INTERACTION-045: A running workflow agent keeps its own model seat

A running workflow agent's model picker identifies that agent and changes its session assignment, not a persistent default for its brief. The Workflow Agent role remains available for defaults. Persona defaults remain available.

## PI-INTERACTION-048: Restart brings everything back

The restart command on every client, and Restart in the web Status sheet, restart the background service from the active release or, in a source run, the checkout's current source. Web clients ask once for confirmation. The terminal returns with the same open tabs, foreground session, and unsent drafts. Other clients reconnect on their own. Running work continues as after an update, including shell commands. When nothing would start the service again, Restart says so and stops nothing. If the service cannot restart, the client stays as it was and says why.

## PI-INTERACTION-248: Unsent drafts survive leaving the terminal

An unsent draft with its attached files survives when the person quits the terminal or closes its window. The terminal keeps it with its own state for the session's project. The next terminal on the same machine shows it in the session that it belongs to. A draft from an empty session appears in the next new session of that project.

## PI-INTERACTION-049: Every tap answers at once

On the web client, every tap or click shows a response at once on any connection, and a pressed control shows that it is pressed. A tap that opens a new or existing session, a subagent, or a workflow moves there at once and shows a loading screen with its name until the content arrives. A control whose action waits on the runtime shows that it is working until the action settles, and tapping it again does not repeat the action. A tap that cannot complete says why, and none of this blocks other input or announces a reconnect.

## PI-INTERACTION-050: Sessions send each other messages

An agent in a session, a subagent, or a workflow can message another agent or a workflow in the same project, and it names which it addresses. A message reaches a working agent after its current action and starts a turn in an idle agent that a client shows. A session that no client shows, a session waiting on a question, and an interrupted or unexpectedly stopped agent hold the message without starting work and tell the sender at once. A person's message continues interrupted work, and a parent's message continues its child unless a person made the latest interrupt.

## PI-INTERACTION-131: Senders find and address their message targets

A child knows its parent, and a parent can find its child sessions and the agents of its workflows. Lists of message targets tell session IDs apart from workflow IDs and name the workflow of each agent. A person's message in a subagent viewer addresses that session.

## PI-INTERACTION-132: A message that no one can read is refused or returned

A deleted or canceled target refuses messages. Only the person or direct parent assigns work after completion, directly or through a trigger they authorized. A finished workflow agent accepts no further input. The same message sent again from the same sender to the same target and address within 30 seconds is refused while the recipient has sent nothing back. A message that no intended reader read returns to its sender when its target finishes or is deleted.

## PI-INTERACTION-133: Session messages show as compact rows

Each session message, sent or received, shows in its transcript as a collapsed row that expands to show it. A delivered message adds no receipt. The row names the direction and the other session by its type and current name, or by its name at sending once that session is deleted. A workflow agent is labeled with its workflow. A message to a workflow names the workflow at the sender and shows in each reading agent's transcript. A failed send shows its cause, and a held send shows a notice with its reason, in the same words on every client.

## PI-INTERACTION-134: A parent's message stands out in its child's transcript

Only a message from the session's direct parent shows as a fully visible message block with its own bar and the sender's color, and the person's messages keep their own color. A subagent's brief opens its transcript as such a message from its parent and never returns to the person's composer. A reply that the parent sends with selected messages from the person shows those words.

## PI-INTERACTION-193: Agents pass images to other agents as images

An agent can pass any image that it sees or saw earlier in its own conversation, or an image file that it may read, to another agent. An image that left its active context still passes by its id. It can send them with a subagent's brief, to every agent of a workflow it launches, or in a message to another session. The recipient sees each one as an image and its transcript shows a preview. A message too large to deliver is refused with its reason.

## PI-INTERACTION-135: Peer messages cannot keep sessions working

After a short chain of peer messages, a further peer message starts no work in a session that answered its turn, also while that session waits on background work. The session reads the message later, and only a person's message ends the chain. The limit never holds a message between a session and its own parent or child. A peer message to a workflow is under the same limit.

## PI-INTERACTION-136: A parent and its own child can wait for each other's reply

A child can wait for its parent's reply without ending its turn, and its card and viewer say so while it waits. A parent can wait for its own child's reply the same way, and Flywheel refuses any other reply wait before it sends the message. A wait ends on a reply, when the addressee reads the message and yields without replying, or when the addressee can no longer read messages. An addressee that waits only on work that needs the waiting session has yielded, so that work cannot keep the wait open.

## PI-INTERACTION-137: Interrupts cut or pause reply waits

When the parent or the runtime interrupts a child, every reply wait on that child ends and no new one opens. A person's interrupt pauses those waits until the person resumes the child, and a new wait can open meanwhile. Interrupt cuts a session's own reply wait, Resume continues it, and a planned replacement keeps it open.

## PI-INTERACTION-138: Each assignment ends at its handoff

A child assignment ends once its handoff is admitted and its changes are in its directory. It then reads no input and makes no tool call or model request, except to rewrite an invalid handoff. Its unread words stay in the parent transcript. They return only to the sending window's open parent composer, after any draft and a blank line. The completed subagent viewer offers a new assignment. It says where unread words are kept. A refused send keeps its draft. An unsent draft moves to the session that the view returns to, once a pending send settles.

## PI-INTERACTION-052: Desktop notifications page the person when a session asks or stops

With desktop notifications on, the web client, desktop app and terminal use the same words for each new question, even in the open session, and each unread stop. The terminal uses a desktop notification only when program status does not cover the alert. Workflow outcomes and turns with work still running never page. A stop does not page someone at that session. Terminals with the project open page for it. If no client has it open, every terminal pages for it. Clicking a terminal notification opens no view.

## PI-INTERACTION-090: A web page notifies only with browser permission and opens the asking session on click

A web page in a browser asks the browser for permission once, when the person turns the Desktop notifications switch on in its Settings. While the browser does not allow the page to notify, the switch shows off. When the browser blocks notifications, the switch says so and says how to allow them in the browser. A click on a web page's notification brings that page to the front and opens the session that asks.

## PI-INTERACTION-177: The desktop app pages every open project natively

The desktop app pages through the system's notifications for every open project, also with its window closed, once per question; the web client in its window pages nothing of its own. A click brings the window to the front and opens the asking session. While the system does not allow the app to notify, the switch shows off and says how to allow it in the system settings.

## PI-INTERACTION-053: A finished turn keeps its progress messages visible

Every client keeps progress messages visible after the final answer by default. The terminal never folds turns. On the web client, a turn that finished without an error can fold to one line between the person's message and the answer. The open turn shows its duration and, for earlier days, its date. The folded line also summarizes the work, including subagents and failures. Finished workflow cards remain visible before the answer. Opening the line or finding a search hit inside it restores the other rows as they were.

## PI-INTERACTION-099: Long durations count hours

On every client, a duration of an hour or more counts hours, such as "6h 3m 41s".

## PI-INTERACTION-054: Running work shows every call

While a group can grow, every client shows all of its calls. Between calls, the heading and earlier rows stay in place. Running work and its controls stay reachable. The web heading shows how long the group has run. A following visible boundary or a settled turn ends the group. Idle completed work does not pulse or show running time.

## PI-INTERACTION-091: The activity line times only its current activity

The activity line at the end of the transcript shows how long its current activity has lasted, such as Thinking… 12s. It counts again from zero when the activity changes. Reconnecting, reloading, or opening the session on another client does not restart it. It never shows how long the turn has run.

## PI-INTERACTION-055: A finished turn shows no file summary

No client adds a file list or a count of changed files to a finished turn. A person can still open individual tool rows to inspect the changes.

## PI-INTERACTION-056: A wide web pane docks the workspace beside the transcript

On a web pane wide enough to keep the transcript column beside it, a panel docked at the right holds the agents list, a subagent, Status, or Review. The list, Status and Review show the selected session and stay open while the person moves between sessions. The panel closes with its own control or with Escape, and Escape in the prompt of a running subagent interrupts it instead. A narrower pane and the phone show the list, Status and Review as sheets.

## PI-INTERACTION-315: A subagent in the docked panel belongs to its parent session

A subagent in the docked panel leaves with its parent session and returns with it, also after a reload. Its Back control returns to what the panel showed before, and to the agents list when the panel was closed. The parent's transcript marks the subagent that is open. The browser's Back closes it. When the pane becomes too narrow, the panel becomes a sheet and keeps the reading place, the draft and the focus. When another client deletes the subagent, its panel closes.

## PI-INTERACTION-057: The web session list leads with what needs the person

The web list shows Needs you, then Working, then Recent. Needs you and Working use bold headings in the text color. Needs you lists unanswered questions before unread stops, newest first within each kind, including closed sessions. Interrupted or crashed turns keep their place by work and recency. As in the terminal, the time ends the title line and reads now, 4m, 14h, 2d or Dec 3. Outside Needs you, a dot marks unread messages: after the elbow on a Working row's second line, else directly before the time.

## PI-INTERACTION-302: The web session list lifts what needs the person and what runs

In the web session list, a session that waits on an answer is a card tinted with the theme's warning color. The card shows the title, the question in at most two lines, the project, the time, and an Answer control that opens the session. Unread stops in Needs you share one raised card. Working sessions share another and show their latest activity. On both cards, an elbow joins each brighter title to a quieter second line. Sessions under a project are flat rows. The open session's row takes a stronger ground and keeps its weight.

## PI-INTERACTION-305: A working row says what the session does now

In the web session list, a working session's row shows the latest activity of its own turn, or Thinking before the turn has produced any. While the session waits on agents, a workflow or a background command, the row shows how many it waits on and what they do now, following them about once a second. Before an awaited agent has any activity, the row names the awaited work if its launch wrote a name, or else states the count. A tool that has not said what it does leaves the earlier text. The row never shows raw shell text.


## PI-INTERACTION-289: One web session list covers the machine

On a paired phone or in a local browser with machine access, one list covers the projects listed in that copy of Flywheel. Needs you and Working name the project below each title. Recent groups sessions by project. Each project's heading offers + to start a session, × for removal when available and View all when more sessions exist. The browser remembers pins by machine, project and session. Opening the list starts no project. Choosing or starting a session opens only its project. The editor and a browser with access to one project keep that project's list.

## PI-INTERACTION-308: The session list opens on what still needs the person

The terminal and web session lists open with the open session in view. After a person answers or skips a question, the next opening of the list shows the remaining Needs you sessions from the top instead. When none remain, the open session is in view. Answering never moves the person to another session.

## PI-INTERACTION-309: A new question opens at the start of its explanation

A person can open a waiting question from Needs you, or with the terminal key for the next session that needs them. The first time that client shows the question, the session opens at the start of the explanation, with the choices at the prompt. Later visits return to the reader's place. When the question has no explanation, the session opens at its usual place. The session does not move after the person scrolls or leaves it.

## PI-INTERACTION-184: The terminal session picker leads with sessions that need an answer

The terminal session picker shows Needs you, then Working, with bold headings in the text color. Needs you lists unanswered questions before unread stops, including closed sessions. Working lists the remaining sessions whose agents are working. Both groups name the project below each title only when the list covers several projects. In either view, Needs you shows the question or stop message when available. Each project follows with a preview of Recent. Search keeps the Needs you, Working and Recent headings. While a session other than the one in front needs the person, the terminal shows how many do.

## PI-INTERACTION-288: Each project preview keeps every pinned, active and open session in Recent

In the terminal drawer overview, each project shows every pinned session, every active session and every session with a tab in Recent. Other sessions fill the preview up to five sessions by default. The person can choose five or ten in the account's appearance settings. Working and Needs you do not count toward this number.

## PI-INTERACTION-287: New session follows the selected project in the terminal drawer

Clicking + or pressing Enter on a project heading starts a session there. The heading offers × when the project can leave the list. Asleep identifies a sleeping project. In a project view, + stays opposite the back arrow, even with no search results. In the drawer, the new session shortcut, Ctrl+N by default, uses the highlighted project. The footer names it. With no clear project, the shortcut does nothing. Outside the drawer it uses the project in front.

## PI-INTERACTION-286: View all opens one project in the terminal drawer

View all aligns with session titles and shows the project's session count. It opens all sessions in that project and selects the first hidden session. A back arrow, project name, session count and + stay above the list. Search checks titles, IDs and messages only in that project. The back arrow returns to the selected View all row at the previous scroll position. With an empty search, the arrow key toward the session does the same. Escape and the drawer shortcut close either view, even during a search.

## PI-INTERACTION-196: The terminal tells its terminal program what needs the person

The terminal client uses one program status for alerts its host accepts, without a second desktop notification. A listed session waiting for an answer comes first, then an unread completion or error. The status names one session or counts the sessions that need attention. Desktop only in Settings routes alerts to enabled desktop notifications instead. Without a status alert, the client reports work in open tabs or idle, as supported. It clears its status on exit.

## PI-INTERACTION-186: A session that stops for the person says so

A session stops for the person when its agent ends a turn with nothing awaited, with a final message or on an error. Standing work, such as a comment watch, can still run, and a notice from it starts a new turn. Until the person reads it, every client lists the session under Needs you. Its row shows the first line of the final message, or the error, and how long ago the session stopped. A session whose turn the person interrupted, also by closing the session, is not listed.

## PI-INTERACTION-187: A session is read when the person is at it

A session's messages are read when the session is in front of a client and the person is at that client. A terminal that reports focus counts while it has focus; any other terminal counts from the person's next key press, click, or scroll. A browser, the phone app, and the editor count while their window is visible and focused. Read state is one per session for every client and device, and reading on one never moves another's view. Tabs passed in the terminal session list stay unread. The person can mark a session read or unread from the list.

## PI-INTERACTION-188: Unread messages mark a session in place

A session with agent messages that the person has not read shows an unread mark on its row and its tab while its agent still works. The row keeps its place, and nothing notifies the person. Messages from before read tracking existed count as read.

## PI-INTERACTION-333: A catch-up says what happened while the person was away

A person who returns to a session after at least an hour finds a short catch-up of everything since their last message, or since they dismissed the previous one. It appears only when the agent's last message does not already cover the absence. A session that stopped once, with that stop as its newest message, shows none. The catch-up is written while the person is away, and opening the session never waits for it. When it cannot be written, the session shows nothing about it.

## PI-INTERACTION-334: A catch-up states the current state and leads to its sources

A catch-up starts with one sentence that says where the work stands. Below it stand the things that need the person, what is done and what is still open, and an empty group does not show. It leaves out what later work replaced. Each line opens the message or the agent that it came from. The agent never sees a catch-up.

## PI-INTERACTION-335: A catch-up is a temporary box in the conversation

On every client, the catch-up is a small box that the person can dismiss, below the newest message of the moment when it was written. It scrolls with the conversation, and new messages appear below it. It goes away on every client when the person dismisses it or sends a message. A catch-up that is still being written holds its place, then shows its first sentence and a control for the rest, and no row moves.

## PI-INTERACTION-282: The terminal session list stands beside the session that it shows

The full-height terminal list opens on the right unless the person chose the left. Titles take one line. The highlight covers the whole row, with > in the first column. The session in front has a bold title and a quieter background when another row has the highlight. For a session without a tab, a read-only preview beside the list shows its project, title, statistics and changed line counts without opening tabs, marking sessions read or starting projects. The list omits line counts. Enter opens the session. Escape closes the list. Narrow terminals show the list above the preview.

## PI-INTERACTION-296: The terminal session list marks sessions with a tab

In the terminal session list, a thin bar at the left edge of a row's first line marks each session that has a tab, in every group and in search results. It stands beside the row's other mark and moves no text. The row's other lines have no bar, so the bars of rows with several lines stay apart. It appears and goes with the tab.

## PI-INTERACTION-297: The terminal session list shows an open tab itself

When the highlight moves to a session with a tab, the terminal switches to that tab beside the list. In a quick run of moves, it switches only where the highlight rests. Closing the list stays on the tab that shows. Opening the list switches to no tab. The key for the last session skips tabs that the person only passed in the list. In a narrow terminal, the list shows a preview instead.

## PI-INTERACTION-283: One key returns to the last session, one goes to the next that waits

In the terminal, one key returns to the session that the person left last, in any project. Quick presses go further back through the last five sessions. A deleted session is skipped. Another key goes to the next session that needs the person, in the order of the session list, and says so when none does. An unsent message stays with its session. The shortcuts list names both keys, and the person can change them.

## PI-INTERACTION-284: The terminal session list slides like a drawer

The terminal session list slides in over the session and slides out again. Keys work during the slide, and the same key turns it around. The text of the session wraps once for each opening and each closing. The right arrow in an empty message box opens the list, and the left arrow closes the overview when its search is empty. For a list on the left, the two arrows change places. A slow connection, a narrow terminal, and the person's setting for less motion show the list in its place at once.

## PI-INTERACTION-285: The terminal remembers pinned sessions

Ctrl+P pins or unpins the session in front, or the selected session when the drawer is open. The terminal briefly confirms the change and keeps the selection on the same session. Pins stay with their project across restarts and changes between active and inactive. The help command opens the command palette.

## PI-INTERACTION-189: Session lists order sessions by their latest turn

Lists with pins put pinned sessions first in Recent, then active sessions, then inactive sessions. Within each part, in Working and in other clients' Recent, the latest turn to start or stop comes first. Opening, closing, reading and restarting do not change that time. A session with no recorded turn takes the time of its newest message. Terminal and web lists put projects with a working session first, then the other projects, each part by latest turn. Empty projects come last, by last use. The current project has no special place.

## PI-INTERACTION-291: Project names and tabs share a color

The terminal shows each project's color on its session list headings and project names, including in search results. The browser and paired phone show the color as a small block before the project's neutral name, wherever the name appears. Session titles in the list stay neutral. When terminal tabs span projects, each title takes its project's color. With one project, tab titles stay neutral. The selected tab keeps its bold title and rule. Status marks keep their own colors. Only a waiting question takes the theme's warning color: its mark in the terminal, and its card on the web.

## PI-INTERACTION-292: Choose a project color from its heading

Each machine assigns twelve presets in order, starting with the most recently used projects. It takes the first free color. When all are in use, it reuses the color whose most recent use was longest ago. The terminal heading shows the project name bold, in color and without an underline. Selecting the name opens the color choices without opening the project. Ctrl+K does the same in the terminal. The choice updates across clients on that machine. The color stays through a rename, a change of order or a restart.

## PI-INTERACTION-300: A web project heading reads as a labeled rule

In the web session list, a project's heading shows the project's color block, then its name in the monospaced face with a slash at the end. The block of an asleep project is an outline, and its heading does not spell the state out. A thin rule follows, then View all with the session count when more sessions exist, and +.

## PI-INTERACTION-290: Remove an unused project from the list

In terminal and web session lists, an unused project's heading offers removal from the machine's list. Removing a project leaves its sessions, settings and files intact. The removal message says that Add project brings it back. Opening it again also restores it. A project in use stays in the list.

## PI-INTERACTION-293: Add project stays in view in the session list

The terminal and web keep Add project in view below the machine-wide session list. It replaces the list with one page. Projects shows every project the machine has on record, most recently used first, and marks those already in the list. Create new project suggests neighboring Git folders without a project record. The terminal also accepts a path. Choosing an entry opens or creates its project, lists it across this copy of Flywheel and brings a new session to the front. A failure stays on the page with its reason.

## PI-INTERACTION-294: A search for a missing project offers to add it

When a search of the machine-wide session list matches a project or folder that the list does not show, the results offer to add it under Not in your list, after the matching sessions. Ctrl+A in the terminal opens Add project with the search text.

## PI-INTERACTION-295: A person without a project learns what a project is

With no project or only one, the session list says what a project is beside the Add project action. A paired phone whose machine has no project explains what a project is and offers Add your first project.

## PI-INTERACTION-084: The web header names the open session and where it works

The web header always shows the open session's title, shortened when space is short. When other sessions need the person and the session list is not beside the transcript, the header shows their count with a question mark in yellow, and choosing it opens the list. A narrow header gives the project name priority over readings. More shows the full project, linked directory and branch. A wide header shows location details where they fit. A web client cannot choose a session's working directory.

## PI-INTERACTION-058: The phone prompt and long messages stay compact

The web prompt is one rounded card with text above a persistent row of controls, including on a phone before the keyboard opens. The row keeps separate commands and attachment controls, the model picker, and the send or run controls. On a phone, Return adds a line to a message or a typed answer, and the Send button sends it. Context usage lives in the header, not the prompt. On every web pane a message from the person longer than eight lines shows those eight lines and a control that shows the rest.

## PI-INTERACTION-220: Autocorrect in the touch prompt

On a touch device, the web prompt lets the keyboard correct messages by default. The Autocorrect button shows and changes that choice without moving the cursor or closing the keyboard. The browser remembers the choice across sessions and visits when it can. Shell and slash commands pause autocorrect without changing the choice for messages.

## PI-INTERACTION-310: Sent text leaves nothing to undo

On a phone, a shake never offers to undo text that the person already sent, whether it was a message, a command, an answer to a question, or a side question. The focus and the open keyboard stay as they are. Text that the person typed and did not send can still be undone.

## PI-INTERACTION-059: The system terminal theme follows the terminal

When the user selects the system terminal theme, Flywheel uses the terminal's reported colors and adjusts text colors for readability on their surfaces. Without reported colors, Flywheel still starts with a usable theme. The choice does not change the independent write syntax palette.

## PI-INTERACTION-060: Every terminal theme remains readable

Every built-in terminal theme keeps text, controls, and diff content readable on their surfaces, including subdued content. Each theme retains its palette character. Theme selection does not change the independent write syntax palette.

## PI-INTERACTION-061: Side questions leave the main session in place

The btw command lets a person ask a temporary side question using the current session's context without interrupting its work. Side questions cannot use tools and do not enter the main transcript or normal session list. Closing a side question stops its pending request and returns to the main session without changing its draft or scroll position. Side questions show history navigation only for multiple entries, Stop only for running work, and result actions only when available. Side history is temporary and bounded, and side requests keep normal request accounting and inspection.

## PI-INTERACTION-086: A person can continue or keep a side conversation

In a side conversation, the person can ask follow-up questions, reopen or copy answers, stop a side request, and clear the side history. The person can keep a side conversation as an independent session that holds the main session's current checkpoint, and a kept session stays available.

## PI-INTERACTION-062: A surface on screen stays and updates in place

On every client (terminal, desktop web, phone web, editor), a surface stays mounted for as long as the thing it shows exists. What the person set on it, such as a minimized question, an open or closed row, a pick, a draft, focus, and the reading position, stays as they left it. Runtime updates, reconnection, and re-reads of the transcript only change the surface in place, even when redrawing it would show newer data sooner. While the client cannot yet trust what a surface shows, the surface stays and holds the actions that depend on it.

## PI-INTERACTION-298: A new choice keeps the old content until its own arrives

When a person changes the scope, tab, range, account or search of a surface on screen, the previous content stays under its own name, marked as updating, until the new content replaces it in place. Actions that need the new content wait. When content for another session, profile, account or scope cannot be read, the previous content leaves and the surface says why and offers Retry.

## PI-INTERACTION-299: A highlight follows its item

In every list, the highlight stays on the item that the person chose when rows arrive, leave or change order. When that item leaves, the highlight moves to a neighbour, and the next action key or press on it only confirms the new item.

## PI-INTERACTION-098: The reader's place holds while content changes

When content above the reader changes size or older history loads, the row the reader looks at stays at the same place on the screen. When the web conversation changes its width, the line of text at its top edge stays there. A list at its top stays at its top while its selected row stays in view, so a row that moves in above the selection, such as a session that moves into Needs you, shows.

## PI-INTERACTION-261: A session opens where the reader left it

In a browser, the phone app, and the editor, a session opens at the row the reader last saw, with the same rows open. This holds after a reload, a client replacement, a page that the system ended without warning, and a visit to other sessions, also when refreshes follow each other. A reader who was at the newest output returns to the newest output. A tapped notification, a search result, a new question, and the control that returns to the latest output show what they name. Two tabs on one session each keep their own place across a reload.

## PI-INTERACTION-063: A background read that fails is not announced on its own

When a client cannot read data for a surface in the background, the surface keeps what it shows and the client tries again by itself. Flywheel does not show a notice for each failed read. While such reads keep failing, one notice says in plain words that some views could not load and that Flywheel keeps trying, and it disappears once they load. A failed action that the person took still says why.

## PI-INTERACTION-064: Crash reports send only after the person agrees

An official release sends no automatic report until the person agrees. The first terminal or phone crash screen asks once whether to send reports automatically. Yes sends the crash report; No sends nothing. A runtime fault never asks. Automatic crash reports in Settings changes the answer. DO_NOT_TRACK=1 or true in the sending process stops them; a terminal started with it saves No and says so. A sent report shows its id; an unsent one says why and offers Copy. A build without an endpoint sends none. While Bug reports is on, the report command sends a report with a note.

## PI-INTERACTION-107: A bug report carries no conversation content

An automatic report holds the error name and stack frames with file names only, never the error message or other free text. A report that the person sends keeps its full text and note. Every report holds the app version and build, the operating system and architecture, the surface, and the session id. It also holds recent warning, failure, and slow-operation records, which carry only metadata such as ids, codes, counts, sizes, and timings. Recognized credential formats and the home directory path are masked; other note text is sent. No report holds conversation, prompt, tool output, or file content.

## PI-INTERACTION-065: Unused sessions can delete themselves

Automatic deletion is off by default per project. With a whole number of days set, Flywheel deletes sessions unused and idle for that many days, including their workflows and agents, just like manual deletion. An open tab, current work, running background work or an active watch protects the session. A paused watch does not prevent automatic deletion. Flywheel checks when the project opens, daily while open and when the setting changes.

## PI-INTERACTION-066: An activity turns red only for a real stall

In the terminal, the status line shows how long the current activity has gone without progress from the model. Each activity starts in its neutral color when it appears and turns red only after time spent in it with no new output or activity change. A wait on subagents or a reply, compaction, a notice, or a lost connection builds no stall time, and the activity that follows starts neutral. A foreground tool call shows Executing until it ends, and a generic wait on background work shows Waiting on work, both in the neutral color.

## PI-INTERACTION-067: Settings save as they change

On every client, a change to a setting is saved as soon as the person makes it, and no settings surface has a Save key or a Save button. A choice, such as a checkbox, a switch, or a highlighted theme, saves when the person changes it. A typed value, such as a number or a name, saves when the person presses Enter or Escape, leaves the field, or closes the surface. Entering an API key is part of connecting an account and is submitted explicitly.

## PI-INTERACTION-326: The web theme picker previews each theme

In the browser and on the phone, the theme picker shows each theme as a small sample conversation in that theme's own colors. The system choice comes first and shows the device's colors. The samples follow a change between light and dark appearance. Saving a choice or searching moves no sample out of its own colors, and the current theme stays marked.

## PI-INTERACTION-100: Settings controls show the saved value

Each settings control shows the saved value, and while a change is being saved the control says so. A change that cannot be saved returns the control to the saved value with a notice that says why. A typed value that is not valid is not saved, and the field says why.

## PI-INTERACTION-199: Settings show what each setting applies to

Settings marks changes to this session, new sessions, both, one named project or one named auth profile. The project is that of the session in front. Unmarked settings apply to all projects. A change affects only its stated scope. A view whose settings belong to one profile names it once, and only when more than one profile exists.

## PI-INTERACTION-204: Settings groups controls by task

Settings groups controls and destinations by task in the same topic order on every client. Each setting has one home. Settings opens with Quick access above the topics under All settings. Selecting a topic shows its controls and destinations. A long topic puts related settings together under headings, in the same order on every client. Every setting in a long topic has a heading, and settings for the terminal alone stand under their own.

## PI-INTERACTION-207: Quick access opens frequent or hard-to-find destinations

Quick access links to Usage, Authentication and Available models, in that order. Each shortcut opens the existing destination. Back returns to Settings. A shortcut appears only when its destination is available. Quick access has at most five shortcuts for frequent or hard-to-find tasks that lack an equally convenient, obvious route elsewhere.

## PI-INTERACTION-205: Settings search reaches controls directly

Settings search on every client returns controls and destinations across topics, with their topic and scope. Names rank ahead of descriptions. People can also search by task, topic, or displayed scope.

## PI-INTERACTION-206: Commands keep the same spelling in search and on submission

Command and Settings searches accept command names and aliases with or without a leading slash. Command tokens ignore letter case. Arguments keep their spelling.

## PI-INTERACTION-068: A launch opens the nearest established project

A launch with the project root option, else a nonempty matching environment setting, opens that existing directory as the project. Otherwise Flywheel opens the nearest directory that this machine knows as a project or that has a Flywheel state folder. It searches up from the starting directory through the nearest Git root, or only that directory outside Git. A monorepo package that is a project stays its own project. When none exists and the Git root differs from the starting directory, an interactive terminal launch asks which to use. Otherwise it uses the Git root, else the starting directory.

## PI-INTERACTION-069: The account home opens as a project only when named

A launch never finds or falls back to the account home as its project. From there, a terminal opens the project used last in this copy of Flywheel, else offers a project on a paired machine. A headless launch, the web command, and a terminal with neither refuse when the account home is the only candidate. The refusal says that the account home holds the account's settings and that running Flywheel elsewhere starts a project there. Commands that work on the account, such as the serve and kill commands, still run from the account home.

## PI-INTERACTION-242: One terminal holds the sessions of every project

One terminal lists the sessions of the projects listed in this copy of Flywheel, and its tabs can hold sessions of several projects. Its start folder sets only the project of the first session. Everything on the screen follows the session in front: project, branch, shell directory, file mentions, settings, models and profile. A notice from another project names it, and its login or cost questions wait until one of its sessions is in front. A terminal on another machine shows one project.

## PI-INTERACTION-243: A project that is asleep keeps its sessions in the list

The terminal lists the sessions of a project that is asleep as they are now, also after another Flywheel process changed them. Reopening a terminal or restarting the service does not reconstruct unchanged lists from history when a current index is available. Showing them starts nothing. Opening a session there, or another action on its row, starts the project. When a project cannot open, its group says why, such as another Flywheel that has it open, and its sessions stay listed. Removing a sleeping project hides it until the person reopens it in that copy.

## PI-INTERACTION-259: Two systems never use the same sessions at once

While a Flywheel on another system, such as a container, may still use a project's data, no other Flywheel opens or moves that data. It says so instead. A Flywheel that was killed cannot report its end, so the terminal lets the person say that it ended.

## PI-INTERACTION-070: Status names the working directory apart from the project

When a session's working directory differs from its project root, status and session details show both, each with its own label. No surface labels the working directory as the project.

## PI-INTERACTION-071: CLI subcommands that act on a noun read noun then verb

A Flywheel CLI subcommand that acts on a noun reads noun then verb, separated by a space, such as events search and auth login. Every subcommand that takes a project directory takes it as the project root option.

## PI-INTERACTION-072: A dismissed notification stays dismissed

Dismissing a notification hides it on every client. While its condition stays unresolved, including across restarts, Flywheel does not raise it again; only a recurrence after the condition cleared raises a new notification. A notification about a provider account or an auth profile belongs to that profile: dismissing it on any client of any project hides it in every project that uses the profile.

## PI-INTERACTION-073: Each client announces new notifications and offers one list

The terminal shows one summary of open notifications at startup and one toast for each new notification. The web client shows the number of notifications that still need attention, named as alerts, beside the session list's search, and it opens their list, where resolved notifications stay as history. The notifications command opens the list on each client. A notification offers an action button only when it has an action, and every notification can be dismissed from the list.

## PI-INTERACTION-075: An empty session leaves no row behind

An empty session has no name, message or shell command from the person. It is removed when the last client that shows it closes its tab or quits, and when its project stops with no client holding it. A runtime restart, planned or not, keeps every empty session, and each open tab reattaches to the same session.

## PI-INTERACTION-076: A malformed configuration file keeps the last valid settings

When a person's edit makes the configuration file malformed, Flywheel keeps using the last valid settings, or the defaults when it never read a valid file, and leaves the file unchanged. Each setting that the problem affects shows a yellow warning on its Settings row and on every group that contains it, and one notice that opens Settings stays only while such a setting is affected. A problem that names no specific setting raises no notice. A fixed file applies at once, without a restart.

## PI-CAP-011: Configuration errors say how to fix them

Flywheel ignores a setting that it does not recognize, with a warning that names the setting and lists the recognized ones, so a configuration from an earlier or later release keeps working. It rejects a recognized setting whose value is ambiguous or unsafe, with an error that says how to fix it. A setting that an earlier release accepted and that no longer has an effect is ignored with a one-line warning that names it.

## PI-CAP-012: The configuration reference shows only what a person can set

The configuration reference shows authored keys, user-facing types and constraints, defaults, examples, and each setting's application mode, and never shows internal identifiers, sensitivity metadata, secrets, or retained values.

## PI-INTERACTION-077: A session closed elsewhere does not reopen behind the person

On the web client, returning to a recently shown session finds it ready without a cold start. A session that another client closed opens again only when the person shows it, and a reconnect never reopens it in the background.

## PI-INTERACTION-078: A service that dies before it listens is named in the startup error

When the account service exits before it listens and wrote no failure record, the client's startup error names the executable, the build, the exit code, and the last lines of that process's error output.

## PI-INTERACTION-079: Flywheel state is never offered for commit

In a project under Git, the project's Flywheel state folder is not offered for commit. Flywheel never edits the project's tracked files to achieve this, the rule does not reach a clone, and a project where it cannot be applied still starts normally.

## PI-INTERACTION-215: A web client opens provider setup on its own and lets the person cancel it

When an open project has no model provider set up, a web client opens provider setup on its own once each time it loads, over the session. The first time a device shows it, it also explains why Flywheel needs a provider. The person can cancel it, and the session then keeps its full screen. A message sent while no provider is set up waits, and provider setup opens again.

## PI-INTERACTION-210: Clickable transcript entries highlight on hover

On every client with a pointer, each clickable top-level transcript entry changes its background on hover. The highlight follows the click target and clears when the pointer leaves it. A noninteractive entry has no hover highlight.

## PI-INTERACTION-080: Terminal clicks land on a header's text and anywhere in a body

In the terminal, a transcript item's header, such as a tool's command line, a diff's file heading, or a workflow card row, takes a click or hover only on its drawn text, box, or image. A body, the text an item shows under its header, takes a click or hover anywhere in its area, including blank lines, the space after short lines, its padding, and its rail. When bodies nest, the innermost body under the pointer takes the click. List rows in dialogs and pickers take the whole band that their highlight paints, and buttons take their padding.

## PI-INTERACTION-264: Agent actions have distinct targets

In the terminal, Open identifies the action of the agent row. Its other actions have quiet backgrounds that cover their clickable text and padding. Hover highlights only the action under the pointer. Clicking between buttons opens the agent.

## PI-INTERACTION-249: The keyboard opens transcript rows

In the terminal, one key selects the lowest row in view that a click would open. Up and Down move between such rows, Enter or Space opens or closes the selected row, and an opened row scrolls into view. Escape leaves the selection, and any other key leaves it and works as usual. The shortcuts list names the key that selects rows, and a person can change it.

## PI-INTERACTION-081: Each command and setting has one name and one way in

The terminal, desktop web, phone, and editor offer every command under the same name, slash token, and aliases. Each accepts the same arguments and performs the same action. A command list shows each command with one short sentence about its effect. The name heads the surface it opens. Search covers names and aliases, and shows an alias that alone matched. An unknown command keeps its text in the prompt with the same notice on every client. Settings shows the same sections, order, row names, choices, and effects. Device permissions and the choice of terminal alert belong to their host.

## PI-INTERACTION-082: Leaving a session ends no work, and Close session ends it now

Closing a session's tab in the terminal, or opening another session on the web, only stops showing the session. Its running turn, its background commands, its subagents, and its workflows go on, and the session shows as working while they do. A used session left on the web stays open, and an unused one goes away (PI-INTERACTION-012). One whose tab closed closes when its turn, agents and commands end, unless the person opens it again before then. Close session is the one action that ends a session's work now, and in the terminal it also removes the session's tab.

## PI-INTERACTION-119: Close session interrupts the turn and leaves workflows running

Close session is the close command, which acts on the session in front in every client and is refused in a subagent or a workflow agent. Every client offers Close session on the row of an active session, and Close session asks for no confirmation. It interrupts the running turn as the runtime so that Resume can continue it, stops the session's background commands and scripts, pauses its subagents, and closes the session. Workflows that the session started keep running, each with its own Cancel.

## PI-INTERACTION-247: Quitting the terminal names the work that goes on

When a person quits the terminal while a session of its tabs works or runs background commands, the shell shows those sessions after the exit. Each entry names the session and its project, says that its agent works or names each background command, and gives the command that opens the session again. One line says how to stop the work. With nothing running, the exit prints nothing.

## PI-INTERACTION-181: The service gives back store space while a project is idle

While a project runs no work, the Flywheel service erases deleted sessions and deletes stored values that newer values replaced or that no record names. It stores repeated prompt text once and gives the freed space back to the disk, a little at a time. When work starts, it stops at once, so work never waits on it.

## PI-INTERACTION-230: An older store is rebuilt once while nobody uses the project

A store that an older release created needs one rebuild before it can shrink a little at a time. The service rebuilds it by itself, without a notification, once the project has run no work and nobody has used it for 10 minutes. It does so only when the store holds less than 8 GiB of live data and the disk has room. A person who returns during the rebuild waits until it ends. A larger store is rebuilt when the person runs Reclaim storage.

## PI-INTERACTION-182: Reclaim storage frees a project's space on request

Reclaim storage is a command in every client. It first shows the store's size, the space it can give back, and the free disk space. On confirmation, the service pauses the project's sessions, rebuilds the store, and opens the project again with the sizes before and after. A paused session continues on its next message. The rebuild needs free disk space for one copy of the store's live data. When the disk has too little free space, the command says how much more it needs and changes nothing.

## PI-INTERACTION-183: The welcome card suggests Reclaim storage when much space is reclaimable

When Reclaim storage can give back more than 1 GiB, the welcome card suggests it, and choosing the suggestion opens the command. The status view always shows the store's size and the space that Reclaim storage can give back.

## PI-INTERACTION-194: A session can move its work into another directory

An agent can move its session's work into another existing directory, such as a worktree that it created. The agent's later tool calls, commands, and child agents start there, and children that already run keep their directory. Earlier history keeps the meaning of its paths, also after a restart or a fork. Every client shows the current directory, and the model gets a reminder of each move.

## PI-INTERACTION-218: People run shell commands in the project they opened

In a session, an initial exclamation mark and space switch the prompt to a shell command. Before submission, every client names the shell and the project directory where it runs, and shows the agent's directory if different. Enter or Run executes the visible command. Escape or Back to session returns the command text to the message prompt. Each command starts in the project directory, even after the agent moves. A directory change inside the command affects only that command.

## PI-INTERACTION-219: The person's shell command has its own row

The transcript shows who ran the command, the command, its starting directory and live output in one standalone row. The row offers Stop while running and shows the outcome and retained output when finished. The command can run alongside an agent. It neither starts nor interrupts a turn, and Flywheel does not send the command or output to the model. Reconnecting never runs the command again.

## PI-INTERACTION-221: Command search puts command names first

On every client, a typed command search ranks every match on a command's name or alias ahead of every match on its title or description. An exact match comes first. A name or alias that starts with the typed text comes next, then one that contains it.

## PI-INTERACTION-280: The data of every project is in one place

Flywheel keeps the sessions, saved files, memory, skills, prompts, and settings of each project in one folder inside the person's Flywheel folder. That folder names the directory where the project's work runs. Flywheel takes no sessions or settings from a repository. A project on another disk keeps its data, except settings and prompt history, in its own directory, and every client treats both alike.

## PI-INTERACTION-256: A project is found again after its directory moves

A renamed or moved project directory opens with its sessions and settings. When Flywheel cannot be sure, such as after a move to another disk, the terminal asks whether the directory is that project. The person can also give a project another directory. A copy, a linked worktree, and a second clone start as projects of their own.

## PI-INTERACTION-257: A project's sessions outlive its directory

Deleting a project directory keeps the project's sessions and settings. One view shows every project with its directory, number of sessions, size, and last use, also a project whose directory is gone. There the person can delete the data of a project after a confirmation that names it. Installed and development Flywheel share the project and its data but keep separate lists and last use times. Forgetting a project removes it from the other lists of that copy only and keeps its data.

## PI-INTERACTION-258: Sessions of a Flywheel in a container join the project

A Flywheel that cannot reach the person's Flywheel folder, such as one in a container, keeps its sessions in the project directory and says where the earlier sessions are. After it closes, its sessions join the project when the person's own Flywheel next opens it. Until then, the terminal says how many wait there. A session that went on in both places keeps the project's version, and the other version stays on disk.

## PI-INTERACTION-260: The person starts the move of older project data

Project data of an earlier release stays in the project directories, and that release can still open it, until the person starts the move. Flywheel says before the move that an earlier release can no longer open these projects. Then each project moves at its next open. One small file stays in its directory, so that an earlier release refuses it instead of starting without its sessions.

## PI-INTERACTION-320: Review shows the net changes of a session

Review shows the net Git changes of the session and its agents, including unpublished edits. The file tree combines folders up to each fork. The first visit shows all changes. After the person finishes a review, the next visit shows changes since then, with all changes still available. One press of Finish review marks every change of the open review as reviewed, on every client, also in files that were not displayed. Only changes made after it was opened are left. Review never delays publication.

## PI-INTERACTION-338: Review credits commits to the session that made or pushed them

A commit belongs to the session whose command made or pushed it. Files that other work also changed are listed in their own group and not counted. Review shows no messages about its own tracking.

## PI-INTERACTION-329: A chat with changes to review says so

When a session has changes to review, every client shows their size and opens Review with one press. The web client shows the added and removed lines in the header, beside the project and branch. The terminal shows the added and removed lines on the prompt frame, beside the model. The numbers match what Review opens on. With nothing to review, neither shows. The last known numbers stay while newer ones are read.

## PI-INTERACTION-318: Review comments reach the agent together

A person comments on a line or span on either side of a diff. Drafts stay with the session across clients. Send delivers all drafts once as one message with their files, lines, quoted code and text. A busy agent receives it as a follow-up and replies in the session.

## PI-INTERACTION-319: Review comments follow their lines

A review comment follows its quoted lines when the code moves. When those lines are gone, the comment shows as outdated with its quote and never attaches to other code.

## PI-INTERACTION-321: Links in an agent's text are short and keep their whole address

In an agent's text, a bare GitHub pull request address shows the repository and the number. A link that the agent named keeps its words, and the web marks it as a pull request. A file path set as code is a link, also when no such file exists. The web shows the file name and line, with the whole path on hover and for screen readers. The terminal shows the whole path. Other code and code blocks stay as written. On the web, links show an underline only under the pointer or the keyboard.
