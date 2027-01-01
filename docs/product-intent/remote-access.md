# Remote Access Product Intent

This document states the current intended experience for pairing, the relay, sealed channels, and the phone client.

## PI-REMOTE-001: Pairing is the only credential

A user pairs a device by scanning a code that Flywheel shows on the machine, or by opening or pasting the link the code carries. Devices are phones, browsers, or terminals on other machines. No account, password, or login exists for remote access. A paired device lists the machine's open projects, reads their transcripts as they stream, and sends messages that appear as the next turn.

## PI-REMOTE-002: Nothing on the machine listens

Remote access adds no remotely reachable listener or tunnel to the machine. Flywheel's account service listens only on loopback for local clients and makes outbound relay connections only after a device is paired or a pairing code is showing.

## PI-REMOTE-003: The relay cannot read a conversation

Every channel frame between a paired device and a runtime is sealed end to end, so the relay, hosted or self-hosted, cannot read a conversation. The relay sees connection setup and routing metadata, such as the ids, names, and versions under which a device lists the machine and its projects, and how many bytes the channels carry each day. It also serves the web client files to the phone. The privacy guide lists this metadata. A device that was never paired, or whose pairing was revoked, cannot attach even with the relay's cooperation.

## PI-REMOTE-004: Remote reachability is always visible

On every surface, the user can see whether the machine is attached to the relay, how many devices are paired, and whether a remote device is attached now. The terminal shows a remote indicator, and the web client shows these readings in Status and Remote access, not as a header badge. Within 75 seconds, an attachment the relay no longer holds shows as not attached with its reason, and a machine that lost its network leaves the phone's machine list. A relay that refuses the machine raises a project notification, but a device that attaches raises none.

## PI-REMOTE-027: A failure to offer asleep projects is explained

When the machine cannot offer its asleep projects to a phone, the Remote view says why, and every local surface keeps working.

## PI-REMOTE-005: The phone shows the same client the editor shows

The phone, desktop web, and editor offer every interactive command, setting, action, and reading the terminal offers, except to order and close tabs, which only the terminal has. The controls fit the device, including touch. A control that affects the terminal names its target. Provider sign-in, paid-use review, auth profiles, role models, provider model lists, and usage work on all three. Only operations that require a device facility, such as opening a file in an editor or scanning a pairing code, depend on that facility.

## PI-REMOTE-025: The phone moves between the session list and a session

On the phone a session sits one screen above the session list, and its header names the session and the project. A back control, a sideways swipe from anywhere on the screen, and the browser's back and forward move between them. Back follows the session hierarchy, regardless of visit order: a child session returns to its immediate parent, and a top-level session returns to the session list. Text selection has generous grab targets and takes priority over swipe navigation and transcript touch scrolling until the user clears it.

## PI-REMOTE-026: The phone shows session changes in the preview

The phone header uses the list's marks without moving the title. Both show the title once, shortened only to fit. Outside search, sessions under a project show one line. Needs you and Working add a line with the project and the question, the stop message, or the latest activity of a working session, never raw shell text. A long press shows changed line counts in the preview, not the list.

## PI-REMOTE-056: Phone session rows fit a finger

On the phone, a one-line session row is 44 pixels tall and a two-line row 52. Swipe controls fit the row. Heading controls keep 44-pixel targets. The rail and the sessions sheet draw the same list at their own smaller sizes.

## PI-REMOTE-041: Session row controls include a preview

On a touch screen, swiping a row left reveals its controls, on one row at a time: preview, interrupt or resume, rename, close, and delete among them. A touch outside that row closes them and still acts where it lands. With a pointer, the same controls appear on hover. A long press, or a right click, also opens the preview. The preview shows the session's stats, its newest output as it streams, the row's controls, and a control that opens the session. A row has no separate expand control.

## PI-REMOTE-042: The phone app wears the chosen theme edge to edge

On the phone, the chosen theme colors the whole screen that the page draws: the installed app's status bar area, the header, and the space around the soft keyboard. A theme change while the app is open recolors them at once. The app keeps the chosen theme while it opens another project or loads again. The status bar area never covers the header's text. The keyboard and the browser's bar above it keep the appearance that the phone's system settings give them.

## PI-REMOTE-006: A user can host their own relay

A user with their own Cloudflare account deploys the relay from a source checkout with one documented command and pairs against it by passing its URL. The hosted phone app works against that relay unchanged.

## PI-REMOTE-007: A slow phone stays attached

A paired phone that is slow to draw or on a slow link stays attached to its machine while a turn streams. The machine never drops a device for falling behind, and the transcript on the phone catches up in place without reattaching or reloading. Unsupported updates from another runtime version are skipped without interrupting supported views or actions, and diagnostic searches identify each one and any session it names. A reconnect happens only when the network itself is gone.

## PI-REMOTE-008: Leaving or revisiting a session keeps the reader's place

Switching away from the phone app and back keeps the session's scroll position, opened rows, and loaded history on screen while the phone reattaches, and reattaching starts the moment the app returns. Switching between open sessions does not reload the app, and a recently shown session appears at once with its draft as left and no loading screen. Output that arrived while the reader was away appears in place. The selected session, the reader's place, and opened rows survive a runtime replacement, a switch between sessions of different runtime versions, the phone ending the page, and an app relaunch.

## PI-REMOTE-043: A session loads ahead of the reader

On a phone, a session opens at its starting place, such as recent messages or the reader's saved place, without waiting for the whole transcript. While the session is on screen, the rest loads in the background without waiting for the person to scroll. Reading through messages that have loaded needs no tap or further wait for the connection.

## PI-REMOTE-009: A paired phone can open an asleep known project

When the machine's account service is installed and the machine is awake, a paired phone lists the projects of that copy of Flywheel. It shows each project as open or asleep and opens an asleep project with one tap. The row says Flywheel is starting until the project reports open, and says when Flywheel could not open it. Add project offers every project the machine has on record and suggests neighboring Git folders by name, without paths. A device never names a path on the machine.

## PI-REMOTE-054: A paired phone can release a project from installed or development Flywheel

In Machines and the initial picker, tapping a project opens it. Its ellipsis menu offers Release and Stop tracking for open projects. Release asks for confirmation naming the project and installed or development Flywheel. During work, the person sees the wait and can manage work or cancel release. Otherwise the project closes immediately, even with clients attached. Release keeps the listing, history and drafts. Disconnected clients do not reopen it. The person chooses where to open it next. If the other copy has the project open, the phone explains how to release it there.

## PI-REMOTE-055: A phone can open a released project in the other copy of Flywheel

When a phone is paired separately with both copies on one computer, a released project missing from the other list offers Open in Dev or Open in Installed. The choice is available when both copies are awake and support it, also after the phone reloads. Success opens the same project with its history, adds it to the other list and leaves it released here. Failure adds nothing.

## PI-REMOTE-021: A paired device can create a project from a repository

A paired device can create a project on the machine by naming a repository to clone, and the machine then offers it like any project it has opened. The machine clones only over https or ssh, with its own git credentials and never a prompt. It clones into a new folder named for the repository, numbered when that name is taken. The clone finishes even if the device leaves.

## PI-REMOTE-022: A person can stop tracking a project on one copy of Flywheel

A paired phone can stop tracking a project without opening it. Confirmation names the project, machine and copy, and explains the effects. Open projects wait for work to finish before release, even if the phone disconnects. The person can cancel while waiting. Only that listing disappears. Files, history and drafts stay. Only a deliberate open in that copy, including through Add project, lists it again. The remote projects command, Remote view and fixed local page also let people forget dormant projects. Remote access names the copy at confirmation. Projects whose directories disappear leave the list automatically.

## PI-REMOTE-023: The machine stays awake for a phone

The machine stays awake while a phone uses a project that the phone opened, and while that project stays open after the phone leaves. A phone that comes back then finds the machine and its sessions ready. Turning off Keep Awake For Phone stops this.

## PI-REMOTE-024: Process initiation controls login startup

The account service's login startup is an explicit action named Process initiation, which reads on or off and says how to change it. A status failure reads unavailable and offers to repair the service. A failed repair says to run the serve install command on the machine and to report a bug if that command also fails. A source build has its own Process initiation, which registers a separate service that runs from the checkout beside the installed build's service.

## PI-REMOTE-010: A paired phone opens straight into its session

Opening the app on a phone that has paired and chosen a project shows a Flywheel loading screen and then the session itself. If the project was released, the person chooses whether to open it again. The loading screen shows the app's icon with its mark in motion and names the project and machine it opens. Pairing instructions lead only when the phone has no paired machine, or when the relay reports that the remembered machine is offline or no longer offers the project. The list of machines always offers to pair another one.

## PI-REMOTE-028: Tapping a phone notification opens what it is about

Tapping a notification opens its machine and project on the session or workflow it is about. A session opens at its newest output, and a workflow opens as its full-size card over its session. A question the notification is about shows open at the prompt. Back follows ordinary navigation, so Back from a workflow returns to its session.

## PI-REMOTE-058: A troubled opening names what it waits for

When opening the hosted page is in trouble, the loading screen names in plain words what it waits for: the page's script, this device's storage, the machine or relay, or drawing the client. A first opening that has not failed shows no such line. After one of these stalls, both the waiting message and the failed message keep naming it until another runs or something is drawn.

## PI-REMOTE-011: The machine's Remote view shows a code or the remote state, never both

While a pairing code is showing, the machine's Remote view shows only the code, its link, and its lifetime. The view returns to the remote state when a phone pairs or the code expires. The remote state lists each paired phone, whether it is attached, and when it paired. A phone appears under the name the person gave it on the phone before pairing or on the machine after. The remote state also lists each known project a phone can open, with paths under the account home shortened to ~. It omits relay reachability, which the prompt frame already shows.

## PI-REMOTE-029: Process initiation decides whether Flywheel starts at login

Where the machine can start Flywheel at login, the Remote view shows Process initiation for the build that serves it, installed or source. On starts that build's Flywheel at login, so the fixed local page and a paired phone can wake a project until the person logs out. Off does not start it at login, though a terminal or editor can start it for the current login session.

## PI-REMOTE-030: On Linux, Process initiation keeps Flywheel running after logout

On Linux, turning Process initiation on also keeps Flywheel running after the person logs out. Where the machine does not allow that, the Remote view says that Flywheel stops at logout and names the command that keeps it running.

## PI-REMOTE-052: Flywheel works on Linux without systemd

On Linux without systemd, such as most containers and Alpine, installation succeeds and says that Flywheel cannot start at login. The first client that opens starts the account's one service, which stays and serves every client. The Remote view there offers no Process initiation.

## PI-REMOTE-012: Every surface reaches the same live session

A project appears once and offers all its sessions through one serving runtime. A requested planned replacement moves running work, subagents and workflows included, to the new runtime, which resumes it with no visible interruption or user action. Every surface then uses the new runtime and keeps its session state. Closing a surface does not end work.

## PI-REMOTE-019: A planned replacement keeps shell commands and scripts running

A planned replacement never cuts or reruns a running shell command. The new runtime takes it over, Stop and its timeout still end it, and its result reaches the session or the script that waits for it. A foreground command or script continues in the background. A running script continues from where it stopped and never repeats a finished call. When the new release cannot continue a script, the agent learns its calls and which commands still run. For other calls, the agent sees recorded results and unconfirmed outcomes. It checks the app before it repeats an interrupted desktop action.

## PI-REMOTE-020: A planned replacement waits for no work and asks nothing of the person

No running command, turn, subagent, or workflow delays a planned replacement. A question that waits on a person stays open: the new runtime shows it unanswered, and the person's answer continues the turn. A session a person interrupted stays interrupted. The replacement never stops a person from sending a message or starting work, asks nothing of them, and shows nothing beyond a foreground command moving to the background.

## PI-REMOTE-013: One account service opens projects on demand

Each machine runs at most one account service, without a console. With Process initiation on, it runs throughout login or, with Linux lingering, at all times. Otherwise the first client starts it and it stays. A project stays open while attached or working and ready for 20 minutes after its last session surface leaves, including when the person closes the last tab. A restart restores the remaining time. Background reads never extend it. A release ends it. Any surface can open a sleeping project.

## PI-REMOTE-014: The phone shows the client of the machine it reaches

The phone shows the client of the runtime serving the chosen project, loaded from that machine through the relay. A newer release on the machine replaces the phone's client without a phone app update or any action by the person. The page redraws in place with the same session, reading position, and opened rows, and says nothing about the change. A phone that loaded a machine's client before, or whose relay has served it, still opens while that machine or its projects sleep, and offers wake as PI-REMOTE-009 describes. Pairing a phone for the first time needs the machine awake.

## PI-REMOTE-057: A phone fetches a newer client before it is opened

When a notification arrives, or while the app is in the background, the phone fetches a newer client ahead of time where the system allows it. The next open then does not wait for the download.

## PI-REMOTE-015: A phone is told when a session needs it

While notifications are on, each paired phone shows a notification, also on the lock screen, when a session starts waiting on a question or stops unread. A question notifies whatever any phone has open, and a stop sends none while the person is at that session. A pausing workflow and a turn that ends while work still runs send nothing. One answered or read before its notification goes out sends none; each new one alerts again. A phone receives notifications from one machine at a time, and the installed Flywheel and a source run on that machine count as one.

## PI-REMOTE-031: The phone app guides a person to turn notifications on

Flywheel has no notification setting of its own, so allowing notifications on the phone is the only step. While a phone cannot receive notifications, the phone app says why and offers the one next step that fixes it, in at most two lines on a phone. The person can dismiss that offer, and it stays dismissed until a session waits on them while notifications are still off.

## PI-REMOTE-032: Adding the phone app to the Home Screen keeps its pairing

A phone that paired in the browser and then adds Flywheel to its Home Screen opens the installed app already paired, straight into its machines and projects. The person never pairs a second time because they installed the app. The browser's install guide shows how the phone's current browser adds a page to the Home Screen.

## PI-REMOTE-033: The installed phone app updates in place

Every change to the phone app reaches an installed app the next time it opens, or the time after when the page's host is slow or does not answer. No update asks the person to remove the app from the Home Screen or to add it again. Only pairing with a new machine needs its own action from the person.

## PI-REMOTE-034: An installed phone app pairs from inside the app

An installed phone app pairs with another machine from its own machines list by scanning the machine's code. Wherever the machine shows a pairing code, it tells a person whose phone already has Flywheel installed to scan the code from inside the app.

## PI-REMOTE-035: A browser on another computer works like the local page

A browser on another computer pairs through the same link as a phone and shows the desktop layout. Where the device's main pointer is a mouse or trackpad, the client uses the desktop text size and offers keyboard shortcuts. A bookmark of the hosted page reopens the paired machine and its last session. The page asks the browser to keep its pairing, and on a computer it offers to install the page as an app, which keeps the pairing when a browser tab could lose it. Wording names a device, not a phone, wherever a computer can see it.

## PI-REMOTE-016: A terminal on another machine reaches the runtime through the relay

A paired terminal on another machine lists the projects of the runtime's machine as open or asleep, and opens or wakes them. It opens one through the remote option or an added answer to its directory question, and creates nothing in a local project directory. A terminal on an older release than the machine updates itself to the machine's release and continues. A newer terminal says the machine has not updated yet and attaches once it has. A terminal on the runtime's own machine attaches locally without the relay. A remote terminal never stops, replaces, or retires that machine's runtime.

## PI-REMOTE-017: A version mismatch is explained, not hidden

A machine whose Flywheel is too old or too new for the relay is refused, and the person is told to update Flywheel, or to deploy the newest relay when they host their own. A phone whose app page is too old for the machine's client says so instead of opening the client.

## PI-REMOTE-018: A source run pairs devices on its own

The installed Flywheel and a source run of Flywheel on the same machine pair devices separately, and both can be attached to the relay at once. A paired device lists the installed Flywheel under the machine's name, and the source run as its own machine named dev followed by the machine's name in parentheses, as in "dev (Studio)". The session list's header shows a source run as dev, with the machine's name below it. Neither is named after a project. A paired device shows each machine's current name, which it learns whenever that machine is awake, without pairing again.

## PI-REMOTE-036: A person sends an auth profile to a machine they paired

From the terminal of the machine that holds an auth profile, a person sends that profile to a machine they paired. The profile of the same name on that machine becomes its default, so that machine serves models from it. API keys and model settings travel over the sealed channel. Each sign-in is made again on that machine from the person's own browser, or with a Claude setup token that the person pastes, so no stored sign-in token leaves the machine that holds it. The command reports each provider as copied, signed in, already there, or skipped with the reason.

## PI-REMOTE-037: A person sets up another machine from their own computer

From their own computer, a person sets up another machine with one command. Given the SSH command, it installs this computer's release there when needed and pairs, with nothing typed there. Without SSH, it shows what to run there and asks for the link shown there. One question then decides the rest: clone the local environment or start fresh. Every question says what Enter does, and Enter always goes forward. At the end the project opens.

## PI-REMOTE-038: A profile send with no person at the terminal sends what it can

When nobody can answer at the terminal, a profile send still copies API keys and model settings. It waits for sign-ins the person can finish in the browser alone, with a device code or an automatic return to Flywheel. It skips a sign-in that needs a typed or pasted answer or asks whether to replace an account. Its result line names the command that makes it later. Such a skip still counts as success when something else reached the machine. A send that copied, signed in, and found nothing fails, so an agent can tell.

## PI-REMOTE-039: Setup signs the machine in to GitHub with its own grant

Over SSH, setup signs the machine in to GitHub before anything is copied or cloned, also when no repository follows. It installs GitHub's command-line program there when needed, shows the one-time code, and opens the device page in this computer's browser. Git on the machine then reaches private GitHub repositories, whether a remote names the web address or SSH. No token or SSH key of this computer is read or sent. The person can skip the sign-in.

## PI-REMOTE-040: An agent can run setup with no terminal

With no terminal, setup asks nothing, so an agent can run it and the person can approve sign-ins in the browser. A flag names the project to clone, and setup never guesses one. Without that flag, setup starts fresh. Private files stay unless their own flag allows them. A question that SSH asks stops setup, as does a missing input, with a line that names it. Setup never opens the project, and it says how to open it.

## PI-REMOTE-044: Setup prepares the repository on the machine

Over SSH, setup runs the commands that the project declares for mise and direnv, installs its tools, loads each environment, and makes the tools available to agent commands. The person saw this before they started a clone. A fresh start reuses an existing project for the named repository instead of cloning it again. If a tool fails, setup shows what failed and continues. Without SSH, setup shows the command to run on the machine.

## PI-REMOTE-045: Private files travel only with consent

Before a clone starts, setup lists each private file by path: untracked environment files and the files they name. It never shows contents. Starting the clone sends exactly those, and with no terminal only their own flag does. One that appears later stays here, and setup names it. AWS credentials always stay. The copies are private to the account. Paths inside the project point into the machine's project, and other paths under this computer's home point into the machine's home, also for files that do not exist yet.

## PI-REMOTE-046: The account travels with a clone

A clone sends the Flywheel settings, tool servers, claude.ai connector choices, skills, memory, instructions, git name and email, and AWS profiles, never AWS credentials. It sends each auth profile that the project's sessions use, with the same default. Existing items on the machine stay. A copied session keeps its profile, also after a rename or replacement here. Settings that belong to one computer never leave it. Setup omits literal server environment values and names the variables to set. Each sign-in is made again there, from this computer's browser or with a pasted Claude setup token, or skipped until later.

## PI-REMOTE-047: A person clones their local environment to a machine

A clone copies one project and the account around it, so that the person goes on there as here. Setup lists this computer's projects from any folder. Enter takes the one that holds the current folder, else the last used one. Before anything leaves, setup shows the project, its size, the profiles, and the private files, and asks once to start. No yes or no question follows. Sign-ins come before the upload. Where a paid account would replace a free-plan account on the machine, the free one stays, and setup names the command that replaces it.

## PI-REMOTE-048: A cloned project arrives as it is on this computer

The machine gets the project at the same place under its home: uncommitted and ignored files, branches, stashes, and all sessions with their files. Folders that tools rebuild, other worktrees, system metadata, and credentials in Git settings stay behind. A session opens and continues in the project's new folder. A folder that already exists there is never changed, and setup says so. This computer's project and sessions stay as they are.

## PI-REMOTE-049: Cloned work waits for the person

Every session, agent, and workflow that works or waits when the clone is made goes on here. In the clone it rests as interrupted, and nothing continues until the person resumes it. Commands that run here do not appear there. Cloud machines of agents here stay with those agents, and the clone never uses or ends them.

## PI-REMOTE-050: An upload shows its progress and survives a stop

An upload shows the part, the percent, the sizes, the speed, and the time left, from what the machine received. A terminal redraws one line, and other output gets a plain line now and then. After a stop, the next setup continues with the same copy at the first part that is missing. It also tries again to place each item that had no place there. The project appears on the machine only when it is complete. Temporary copies go away at the end. The next setup removes one that nobody continued for three days.

## PI-REMOTE-051: A fresh start sends nothing from this computer

A fresh start installs Flywheel, signs the machine in to GitHub, and asks for a repository to clone there. Enter skips the repository. It then installs the repository's tools. It sends nothing from this computer unless a flag names it.

## PI-REMOTE-053: Remote setup can create or reuse a host in AWS

A person can create or reuse a machine in their AWS account through remote setup. They see the cost and transfer scope first. They can stop and restart it without losing projects. Removing its data requires separate confirmation.

## PI-REMOTE-059: A linked file opens over the chat

On the web client, a link in a reply to a file in the session's folder or a session scratch folder opens over the chat. Images zoom, pages run isolated, text shows its numbered lines, and every file can be saved. A link that names a line opens the text there, with the line marked. A line past the end opens the end. Nothing transfers before the tap. A file that cannot open says why.
