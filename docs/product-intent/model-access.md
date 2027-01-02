# Model Access Product Intent

This document states the current intended experience for authentication, authorization, provider configuration, model eligibility, selection, routing, and failover.

## PI-MODEL-001: Invisible automatic provider failover

Automatic provider failover is invisible while an eligible, authorized fallback exists, except for the paid-key line (PI-MODEL-114). Flywheel tries candidates in resolution order within the same turn and tool call, preserves completed work, and attributes usage and cost to each attempt. It passes over a candidate only when its quota or credits are spent, or its account lacks the model or its extended window. It asks a candidate with a recent rate limit or outage last (PI-MODEL-111) and leaves one that keeps failing (PI-MODEL-060). It reports a quota failure only after every authorized candidate is spent or ineligible.

## PI-MODEL-058: Failover order spends expiring included quota first

Flywheel orders failover candidates by spend class: included subscription use first, then prepaid balance, automatic subscription spend, direct API spend, and aggregator spend. Inside a class, candidates follow provider rank and then account order. For included use of a provider whose accounts reset at different times, such as Claude, the soonest known reset of the expiring quota decides before account order. An account with no known future reset follows those with one, and a session leaves its current account when another account's quota expires sooner.

## PI-MODEL-059: A failure the request caused is reported at once

Except for content refusals (PI-MODEL-031) and blocks without a stated reason (PI-MODEL-118), Flywheel reports request failures such as malformed requests, bad credentials or unclassified errors at once without trying other candidates. The report names the failure, never spent quota or credits. For bad credentials on a provider whose accounts never rotate (PI-MODEL-094), the request moves to another provider when the person does not log in again.

## PI-MODEL-060: A failing candidate is retried in place before failover

Flywheel retries a candidate that drops the connection, throttles, or reports overload in place with bounded backoff, and moves on only when those retries are spent. When the provider states a wait, the next try comes after it. A stated wait over a minute ends the retries at once and, without another route, becomes that agent's own wait (PI-MODEL-063). A rate limit that names no spent usage window, such as too many concurrent requests, is throttling that clears as other requests finish, never spent quota, whatever its text says.

## PI-MODEL-118: A block without a stated reason is retried

When OpenAI blocks a request and names no policy or reason, Flywheel treats the block as a fault that can clear. It retries in place and then tries the other routes. When every route fails, the session waits and tries again by itself, without a message from the person. An unattended agent counts each blocked run as a failed attempt (PI-AGENT-118). The retry status and the wait state the provider's own words. A refusal that names a usage policy stays a content refusal (PI-MODEL-031).

## PI-MODEL-115: Retry progress stays visible until output resumes

The session status shows reconnect progress while the request waits. The terminal shows the retry count and reason until the model produces text, reasoning or a tool call, or the request ends. Acknowledgement alone does not clear the reason. When Flywheel times out waiting for OpenAI output, the status names the model and the time spent waiting. It distinguishes this local timeout from a failure the provider reported.

## PI-MODEL-111: Trouble in one session never stops another session

When a provider rate limits one request, or answers it with an outage, other requests use their other routes first for a while. This never holds back a request that has no other route, so another session, a subagent, or a person's new message still reaches the provider. A rate limit concerns only the account that met it, and an outage concerns the whole provider. Only a failure the provider stated has this effect, never a lost connection. The time starts short and grows only while the trouble lasts.

## PI-MODEL-114: A session says when a paid key takes over a model

The session announces paid key use for a model only when at least one included subscription was passed over and every such subscription reported spent quota. The line names the model, the key's provider, and the spent limits. Only an announced switch gets a return line when a subscription serves the model again and no paid request ran for ten minutes. Each change gives one line, also when many agents of the session move together. The allowed paid use of a subscription counts as the subscription. The line asks nothing, delays no request, and reaches no model.

## PI-MODEL-083: A response whose reasoning repeats itself is resampled

When a model's reasoning collapses into repetition, Flywheel stops that response and requests a fresh one from the same provider, at most twice per response. The last fresh response runs without reasoning where the model allows that, and Flywheel accepts it in full. The session status says the model repeated itself, and each stopped attempt appears as its own request.

## PI-MODEL-002: Background process model visibility

Background process lists prioritize the full, wrapped goal and show the current resolved model and reasoning effort for each process that has one. Internal process identifiers are not displayed.

## PI-MODEL-003: Actionable unsafe account storage

When unsafe account storage blocks model access, Flywheel identifies the affected provider and storage path. It marks that provider as needing attention in Authentication and raises one actionable provider-specific notification. It stops retrying affected candidates until the credential store changes, keeps completed work, and lets the session retry after repair. If the file names no affected provider, Flywheel reports the authentication file itself.

## PI-MODEL-005: Subscription usage threshold crossings

Each auth profile has its own subscription usage alert thresholds. Flywheel notifies once on an observed crossing from below each configured threshold. A first observation already at or above the threshold is silent. A threshold becomes eligible again only after observed usage falls below it. Notifications identify the subscription and relevant usage window, use whole-number percentages, and include the time until reset when known, in the words that Usage shows.

## PI-MODEL-006: Banked subscription usage resets

Usage lists every available banked reset with its expiration, earliest first. Its one Apply action reviews the earliest-expiring reset, which applies only after the user confirms it. The provider decides at redemption whether a limit resets, and Flywheel reports that outcome and refreshes usage after it. In an interactive client, when no provider can serve a request and an account refused for used-up included usage has a banked reset, the refusal says so and points to Usage to apply it.

## PI-MODEL-004: Consolidated model identity

Equivalent provider spellings and stable route variants of one model appear and persist as one dotted model choice. Each provider receives the exact identifier of the selected eligible route. A dash between numbers becomes a dot only when a version follows it. For example, claude-opus-4-5 appears as claude-opus-4.5, but qwen3-8b stays unchanged. Dated snapshots appear under the model's undated identity. It routes to the provider's undated identifier if one exists, else the newest dated one. A moving provider alias is never a model identity. The model behind it takes the snapshot name that models.dev records, or else the alias.

## PI-MODEL-108: Snapshot names for providers outside models.dev

A moving provider alias takes the snapshot name that models.dev records (PI-MODEL-004). When models.dev has no entry for the provider, the provider's module can record the snapshot that a comparison with known hosts proved.

## PI-MODEL-047: Saved model choices survive identity changes

A model pinned in Flywheel's configuration file, or chosen in an account's model preferences, keeps working when its version is spelled another way or carries a snapshot date. When a release gives a model a new identity, Flywheel rewrites the saved choice once the catalog names that model.

## PI-MODEL-048: Model lists show only routes that can do coding work

A provider route is listed only when it has a known price, calls tools, and takes and returns text. A router that picks the model for each turn, such as Nexus Auto, is listed without a fixed price when its responses state their cost. A batch-only route is never listed. A stable provider model stays listed when its own provider describes nothing about it, as long as another source prices it and states that it calls tools on text. Models of a custom or local provider, whether its entry lists them or its server reports them, are always listed.

## PI-MODEL-049: A provider's free wire is a free route of its model

A provider's free wire, such as an OpenCode Go identifier that ends in -free, is a free route of its model when the provider also serves that model on a paid wire. An account uses such a free route only when its free routes are on. A free wire of a model that has no paid wire is that model's own route and serves it without free routes.

## PI-MODEL-013: Profile-scoped training-route consent

Contributor routes are ineligible unless the active auth profile explicitly allows providers to train on requests sent through those routes. No other profile or account-wide value fills in for this permission, and a change applies from the next model request.

## PI-MODEL-017: Account-scoped OpenRouter free routes

OpenRouter free routes are off by default. For an exact OpenRouter account that includes them, Flywheel shows free variants under the same model choices, prefers an eligible free route, and retains that account's paid route as fallback. This preference does not grant contributor or training-route permission.

## PI-MODEL-014: Automatic session naming resumes after access recovery

When a recoverable authentication or provider-configuration condition blocks automatic session naming, Flywheel keeps the immediate quick title and retries naming after that environment refreshes, without delaying the session's work.

## PI-MODEL-007: Consistent provider request identity

Provider requests identify Flywheel consistently wherever the provider permits application attribution, while required provider compatibility identities remain intact.

## PI-MODEL-008: Model lists give their width to roles and models

A list of model assignments shows each role's name, model, and effort. The terminal adds no mark for a role that the person changed, because the mark took the cells of the role names; the model picker of the role marks its default and current models. A web or phone list, which wraps a long name instead of cutting it, says set by you beside a role whose own setting gives it another model or effort than it would inherit.

## PI-MODEL-009: Provider controls target exact accounts

Provider and account rows open Provider Settings, whose subscription model controls apply to the exact account being edited. Extra billing is account status, not a model-selection target. New credentials replace rejected credential data rather than preserving its rejection. Account settings distinguish usage status from model access and recommend recovery actions for the reported condition.

## PI-MODEL-116: Authentication lists the person's providers before those to add

Authentication first lists each provider that has an account, a key, a server, or a problem. Each account shows one state, in the same words on every client. Below, a list to add from holds every provider that can take an account, also one that already has accounts, so a second account is added like the first. A provider that takes one key leaves that list while it holds a key, and its row offers to replace it. Rows keep their order while the view is open.

## PI-MODEL-123: Authentication separates subscriptions from API keys and servers

The person's providers stand in two sections: Subscriptions, then API keys and servers, which also holds search keys. An empty section shows no heading. In each section, the providers that need action come first, and the terminal opens with its highlight on the first provider that needs action. Each provider stands at the top level under its own name. Only a provider with several accounts shows them indented below its name.

## PI-MODEL-117: A login reads expired only when it needs the person

An account reads Expired only when its login cannot renew itself. A login that Flywheel renews with its next request reads Connected, and a login that the provider refused reads as needing attention. No client shows a usage state in place of a login problem.

## PI-MODEL-061: Authentication list navigation keeps the selected row in view

Arrow-key navigation in the authentication list keeps the selected row visible. Revealing the first row of a section or provider group reveals the headings immediately above it when they fit with the row. The selected row takes priority when the viewport cannot fit both.

## PI-MODEL-012: Complete searchable provider catalogs

Every provider account's model controls show at once every usable stable model in that account's latest valid catalog, even one no other catalog matches. That catalog is the account's saved first-party catalog, refreshed in the background. The models.dev catalog replaces it when discovery is unavailable or unusable, and joins it when the provider lists only part of what a login serves. It is never a separate provider or picker section. People can search the complete list, sorted newest release first, edit it, and deselect all its models, even when discovery fails or the account cannot send requests.

## PI-MODEL-085: Undiscovered accounts show as being discovered

An account whose model discovery has not yet run shows as still being discovered, never as failed or unavailable.

## PI-MODEL-064: Only checked models of a current account serve requests

Outside provider controls, only models checked for a current exact account enter model selection and request routing. An enabled model in the account's latest valid catalog is eligible for requests at once, unless it waits for an access check. Viewing or editing preferences never authorizes requests, and an account whose authentication is rejected serves no requests until a new credential replaces it.

## PI-MODEL-065: Unconfirmed models are checked before they serve

SuperGrok and Google Vertex accounts show usable coding models from models.dev at once as editable preferences, and so do Claude subscription accounts for models their login does not list. Background checks that never bill or enable paid use confirm what each account can serve. Pending models stay unchecked unless the person selects them. The provider's setting in that profile applies only after a successful check. Only a successful check makes a model eligible for requests.

## PI-MODEL-092: A Google Vertex key reaches every global model

A Google Vertex express key reaches every model that Vertex serves in its global location. Flywheel finds the key's project when the key is added and keeps it with the key, so the person enters only the key. A key saved before this behavior gains its project on first use without a new login.

## PI-MODEL-084: Access check results persist until a recheck

An inconclusive access check never erases an earlier success. An explicit refusal hides the model, and every background discovery checks it again, so a model that an account gains appears after the next discovery. A manual recheck checks every model of the account at once. Every check result survives restart and token refresh.

## PI-MODEL-109: OMP Pass and Fireworks Nexus list only the models that the account can use

OMP Pass and Fireworks Nexus list some models that they do not serve to the account. Each discovery of such an account checks every listed model without billing. A model that the service refuses to the account appears in no model list of that account and serves no request. A model that the account gains appears after the next discovery. A check without a clear answer leaves the model listed.

## PI-MODEL-121: Fireworks Nexus serves the open models of a plan

Fireworks Nexus serves the open models of a person's Nexus plan, and Fast where Nexus has a faster version of the model. Nexus Auto is listed as a model of its own. It picks an open model for each turn and never uses the person's own Anthropic or OpenAI account. A key without a Nexus plan is refused at login with the reason.

## PI-MODEL-122: Fireworks Nexus stops at the plan limits while paid use is off

When a Nexus account reaches its 5-hour or monthly limit, Flywheel sends it no more requests until the reset, also when extra usage is on at Fireworks, unless the person allowed paid use. Requests that start before Flywheel reads the new usage can pass the limit.

## PI-MODEL-066: A model refusal affects only that model and account

A provider's refusal of a model, or of only its extended context window, applies to that model on that account alone. Flywheel does not retry the refused model or window on that account, mark the provider unreachable, or mark the account's quota spent. When no candidate can serve the request, the notice names the refused model or window and offers the model command, never a rate limit. The refusal survives restart and token refresh. It ends after 24 hours, when the account gets a new credential, or when an access check of the model changes from refused to passed.

## PI-MODEL-067: A refused model or window leaves the account's offer

When a provider states that an account cannot use a model, the model leaves that account's model controls and request routing. When a provider refuses only the extended context window, the account offers the model at the standard window, and the next message uses that window and compacts the session first when it does not fit. When that refusal comes before any part of the response, Flywheel sends the same request once more at the standard window instead.

## PI-MODEL-068: Each provider has its own default for new models

Flywheel never maintains or curates which models a provider offers. Each provider in an auth profile has its own switch for enabling new models automatically. It starts on and applies to every account of that provider in the profile. Changing it keeps each account's current selections and deselections.

## PI-MODEL-010: Usage reads the same way on every client

Usage is one view with Accounts, Spend, and History a tap apart. A line beside the switch gives the reading's time and whether it is refreshing, delayed, or failed, and never hides the reading or switch. Each account shows its name and what is left or why there is none, with its plan, signed-in identity, and paid-use permission. Accounts start closed and open one at a time; the terminal lists them beside the selected one's details. Those show a bar per provider window with its reading and reset time, its banked reset with Apply, and Flywheel's activity.

## PI-MODEL-052: Usage account rows fit each account's provider

An Anthropic subscription account's details show its weekly all-models usage window, its five-hour window, and each weekly per-model window under the model's name. ChatGPT per-model windows stay hidden until the person asks for them. A Claude usage-only enterprise account reads as a metered account, with no provider allowance or usage windows, only what Flywheel tracked and billed. No account row shows an internal account id.

## PI-MODEL-124: A closed account row shows its fullest window

In Usage, a subscription account's headline shows the highest used share among its usage windows that cover the whole account, in that window's own color. A window whose reset time has passed does not count while another one runs. A limit for one model or feature does not set the headline of an account that reports an account-wide window.

## PI-MODEL-104: A full allowance shows as exhausted

In Usage, a current subscription reading shows 100% used in red when the displayed allowance is fully used. A partial reading never rounds up to 100%. Provider Settings shows the included quota as exhausted when any account-wide allowance is full, even if paid use remains available. A limit for one model or feature alone does not exhaust the account.

## PI-MODEL-105: Pictures follow the account's spend permission

A picture spends an account as a session's model request does: included use first, then only the paid modes that the person allowed, then API keys. Accounts that serve the same image model stand in for each other, and Flywheel never changes the image model on its own. A request that may already have made a picture is not sent again on another account. When no account can serve, the call fails at once with the reason and any reset time, and the agent continues without the picture. Usage lists each request under its image model.

## PI-MODEL-053: Usage reports each account's tracked activity

Each account's Flywheel activity reports the current local calendar month with its dates, and each current account-wide usage window beside its reading and reset time. When tracking began inside a period, the account states that date once. While Usage is open, activity updates as requests are recorded. Missing or partial accounting is explicit. An unknown price is flagged on its account and model and adds no money. A period reads incomplete only while an ended request's usage is not yet in the ledger; a request in progress does not make it incomplete. An unavailable ledger reads unavailable, never zero.

## PI-MODEL-054: Spend keeps measured usage apart from money

Spend reads over a chosen range as one table: the total, then each account with its models, each with money spent, subscription value, and tokens. It shows all tracked activity. Opening or selecting a row shows its reported cache reuse, token breakdown, and measured request count. Requests that a provider served without a usage report, or whose report ended early, show as unmeasured or partially measured. An unmeasured request adds no tokens or money, and a partially measured request adds the lower bounds it reported.

## PI-MODEL-055: History charts each account's use over the range

History offers every account, metered keys included, and for a metered key it charts spend climbing through the range to its total. For a subscription it charts each window that the provider still reports and that saw use in the range, rising as the window fills and dropping where the provider reset it. Each reset is marked once while the marks can be told apart, and the latest and peak readings sit beside the window's name. Billed spend beyond the plan charts beneath the window when there was any.

## PI-MODEL-015: Model picker names the providers that can serve each model

The model picker names each model's eligible providers once each, in resolution order for the active auth profile. It never names a model's API format. The provider that would serve the model when the picker reads its models stands out. No provider stands out when none can serve. The terminal shows the highlighted model's providers by full name beneath its price details, joined by arrows. The web client shows one line under each model's name. It lists short provider names up to the serving one and counts the rest, or lists every provider when none can serve.

## PI-MODEL-044: Model picker shows effort and price in place

The model picker shows each eligible model's effort levels and the effort that will apply, adjustable before confirming both. A model that takes no effort shows none anywhere, so no screen shows an effort that is not sent. Each option shows the role's effort adjusted to the model's levels. Changing one role never changes another's effort. The picker shows the highlighted model's input, cached input, and output prices per million tokens, or its fast prices with Fast on. Among several providers, price and effort set each come from the first in selection order that states it, else models.dev.

## PI-MODEL-120: Effort levels are those the serving provider runs

A model's effort levels on a provider are those that the provider's own model list states. The models.dev catalog supplies them only where that list states none. OpenCode Go passes every effort through to the model, so its models also offer each level that models.dev records for the model's maker.

## PI-MODEL-103: The price bar compares a model with every enabled model

The terminal model picker shows the highlighted model's input price as a mark on a bar that runs from free to the highest input price among the models the picker offers. The mark follows the model's share of that highest price on a scale that keeps cheaper models apart. A search never moves a model's mark. The bar follows when the offered models or their prices change.

## PI-MODEL-102: The terminal model picker marks models with symbols

The terminal model picker marks the role's default model, the current model, and each model that offers Fast with one symbol each, never with words in the row, so model names keep the space. The Fast symbol also shows whether Fast is on. A key beside the search text says what the symbols mean when the picker has room for it.

## PI-MODEL-099: Adaptive effort is opt-in

Adaptive is an experimental effort choice for OpenAI models on routes that support it. The model picker lists it last, simply as Adaptive. The terminal shows it as the last block in the effort meter. Flywheel never chooses it as a shipped default or ranks it on the fixed effort scale. When a route cannot serve Adaptive, it uses the closest supported effort to High without changing the saved choice. Adaptive does not turn on Persistent mode.

## PI-MODEL-106: Fast mode is a choice beside effort

Each session and each model role has a Fast switch beside its effort, and it is off until the person turns it on. The Fast command switches it for the conversation in view. The model controls on every client show the switch, with the provider's own words on speed and usage, when a listed model offers Fast or Fast is on. The model label says fast while the model in use serves it. The choice applies from the next request and stays when the model changes.

## PI-MODEL-107: Fast mode uses only the routes that offer it

With Fast on, a request uses only the routes that offer Fast for its model, in the usual order, and skips every other route even when it has included use left. Fast never authorizes paid use. When none of those routes can serve now, the agent waits, and the notice says that turning Fast off allows the other providers. A model that no eligible route offers Fast for answers at standard speed. A request that reaches only a provider's fast limit is answered by that provider at standard speed. Usage and cost count the speed that the provider served.

## PI-MODEL-119: Provider chains in model controls follow the Fast switch

With Fast on, the providers that a model control names for a model are only those that Fast can use, and the provider that would serve with Fast on stands out. Flipping the switch changes the names, the prices, and the provider that stands out at once, before anything is saved. Flipping it back shows every eligible provider again. A model that no eligible route offers Fast for keeps its full list.

## PI-MODEL-045: Confirming a model that cannot serve now keeps the choice

When the person confirms a model that the profile cannot use at that moment, Flywheel keeps the choice. The confirmation names the model and says that each agent that uses it waits until it can serve.

## PI-MODEL-046: Model choices refresh quietly in the background

Opening model selection or provider model controls shows saved choices at once and starts background discovery at most once per auth profile every five minutes, failed attempts included. While Flywheel runs, background discovery also runs at least once an hour for each open auth profile. Ordinary background discovery shows no loading transition or success toast while usable choices remain.

## PI-MODEL-016: Every agent role has an eligible default

Flywheel resolves each role once at agent startup. A saved pair always applies. Otherwise, the role tries its ordered model and effort pairs, including repeated families. Then it takes its fallback tier's newest model, subscription-served first, at its fallback effort. A benchmarked role's fallback is the average price tier, rounded toward cheaper, and the most common effort, ties to higher, of its settings that pass the benchmark filters. Another role uses its first preference's tier and effort. An empty tier yields to the nearest populated tier, then an unranked model. An unsupported effort maps to the nearest supported one.

## PI-MODEL-110: Scripts' model calls have a role of their own

The role of a script's model calls appears in model settings like every other role. A script cannot choose the model. Its default models and efforts are those of the Explorer role.

## PI-MODEL-087: An agent never changes its model on its own

Every agent, the main agent included, runs only on its own model and effort. Flywheel never moves an agent to another model, also when its model's quota is spent, its account is signed out, or its model is turned off. The agent waits until its model can serve, and only the person changes its model. A saved model that every account turns off follows the newest turned-on later version of its family, such as a newer GPT Sol for an older one.

## PI-MODEL-057: Role selection waits for model discovery

A profile whose model access is still being checked waits on discovery before it selects a model. A profile with nothing reachable shows the existing authentication or no-provider guidance.

## PI-MODEL-011: Paid-provider admission uses provider evidence

Flywheel skips a paid provider candidate before dispatch only when current provider-owned balance and pricing evidence proves the request unaffordable under that provider's billing rules. Unknown affordability remains the provider's decision, and another eligible candidate can serve.

## PI-MODEL-018: Paid use is asked once and never blocks

Connecting a subscription account whose provider reports paid capacity ends with one paid-use question that names the account, explains that paid use stays off until allowed, and offers each paid mode as a choice. Closing the question records that paid use stays off, so it does not return. Paid capacity detected outside a connection flow raises the same question once at the next safe moment, and it never blocks other work. The terminal never asks while the session on screen runs a model turn, and the editor and phone show a notice that a question waits instead of interrupting work.

## PI-MODEL-050: Each profile keeps its own paid-use answer for each account and mode

Each auth profile keeps a separate paid-use answer for each account and each paid mode, with prepaid and automatic billing kept apart. A different profile or account starts with paid use off and unanswered, and a token refresh keeps the answer. The person changes the answer later in Provider Settings.

## PI-MODEL-051: An allowed paid mode serves like an API key

After an account's included usage is gone, Flywheel sends requests through an allowed paid mode as it would through an API key, and the provider decides whether to serve them. Usage readings are shown for tracking and never block an allowed paid mode. Flywheel offers no profile-wide spend limit, billing toggle, or purchase path.

## PI-MODEL-019: Session title model selection

People can choose the model and reasoning effort used for model-written session titles in the Background section of model configuration. Each title request uses the current setting of the session's auth profile and skips an unreachable saved model together with its effort. Without a reachable saved choice, titles try GPT-6 Luna, Claude Haiku 5.5, then Gemini 4 Hydrogen, all at low effort. Otherwise titles use the newest reachable cheap model at low effort, then the nearest populated tier, then any reachable unranked model.

## PI-MODEL-086: Automatic session naming

A new session, and a workflow run that its launch did not name, shows a quick title from the first words of its first message at once. A model then writes a better title and short title from the start of that message, unless a person named the session. A title request that calls a tool ends there, and the quick title stays. Interrupting the session also stops a title request, and the next message asks again. A headless run keeps the quick title, and Flywheel makes no model request to name it.

## PI-MODEL-020: Current subagent model visibility

Child viewers and linked subagent cards at every width show the child's current model and reasoning effort, and update when either changes (PI-INTERACTION-151). A model or effort change in a child viewer applies only to that child, at its next request. An unsupported effort maps to the nearest supported effort. A model that cannot serve makes the child wait and never refuses a subagent dispatch.

## PI-MODEL-021: Model selection applies at each request

An agent uses the current effective model, reasoning effort, speed, and provider options at each request boundary, and keeps that selection for the request and its tool calls. A selection change applies to the next request without replacing the runner, losing conversation state, or interrupting background work. General agents inherit the selection of the parent request that starts them.

## PI-MODEL-062: A switch across providers continues the conversation

Each switch between model families, providers, or the Claude engine and another route continues the same conversation without a warning, even after repeated switches and while tools run. The agent reads its earlier replies, progress updates, and tool work as its own. After a switch to Google Antigravity, which accepts no structured history, it reads the earlier work as text. It never reads another model’s private reasoning. Incompatible private reasoning never interrupts the conversation or removes tool work.

## PI-MODEL-022: Prefilled SuperGrok sign-in

SuperGrok sign-in opens a verification link with the device code included, without asking the user to copy or enter it.

## PI-MODEL-023: Auth profiles remain available and deletion transfers sessions

Flywheel always provides at least one auth profile. Creating, renaming, or deleting a profile updates already-open clients without a restart.

Deleting a profile first moves its saved sessions and workflows to a destination that the confirmation names, or that the person chooses there when several profiles remain. Deleting the last profile creates a fresh Default that inherits no credentials or profile-specific settings, and its sessions and workflows move to it.

## PI-MODEL-024: Provider-scoped prompt-cache retention

People can set prompt-cache retention for each API provider that supports a retention control. Without a setting, a provider that offers a choice of lifetime keeps the main agent's cache for one hour and every other agent's for five minutes, and any other provider keeps its default. A policy applies from the next request to that provider, including a fallback request, and never changes subscription policies or an explicitly uncached request. A provider refusal identifies a selected model that cannot serve the requested policy. A provider-managed policy does not promise a fixed cache lifetime.

## PI-MODEL-026: Terminal API-key entry shows a character count

When a person enters an API key at a terminal prompt, the terminal never shows the key, only a count of the characters received that stays current while they type, paste, or edit. When they press Enter, Flywheel confirms the key with the hint that the stored-key status shows. The hint is the last 4 characters behind a mask, "!command" for a command reference, or the variable's name (PI-MODEL-113). A cancel leaves no key text on screen, and piped input gets no count or confirmation. The key never reaches a log, an error message, or the prompt's input history.

## PI-MODEL-113: An API key can name a variable

Wherever a person enters an API key, they can type $ and the name of an environment variable instead, such as $CORP_KEY. This works for every API-key provider. Flywheel stores the name and reads the variable from its own environment, else from the person's login shell. On Windows, it reads only its own environment. A service that a terminal started keeps that terminal's value until the service restarts. Authentication shows the name, never the value. When the variable is not set, the login is refused and the message says so.

## PI-MODEL-027: Claude through a Claude login for each profile

The Anthropic Subscription provider serves Claude models through the Claude engine that ships with Flywheel, which runs and keeps each sign-in. Flywheel never reads, stores, or sends a Claude sign-in token except a setup token that the person gives (PI-MODEL-082, PI-MODEL-112). It never reads, uses, or changes a Claude login that it did not create. Each Claude login belongs to one Flywheel profile: a new profile has none, and Disconnect logs out of that profile only. In another Flywheel home of the same computer account, a profile can use an engine-kept login by reference, and Disconnect removes only the reference.

## PI-MODEL-112: A person can log in with a Claude setup token

A person can paste a token from Claude setup-token where a Claude login asks for its code, on every client and in the terminal command. Flywheel stores it only after Claude accepts it, in that login's own folder, readable by its owner only, and otherwise says why. The token is an ordinary account of that profile, named by its last four characters, and only the Claude engine receives it. No agent shell command inherits it, and no log or stored session holds it. Logging in again with a new token keeps the account, and Disconnect deletes the token.

## PI-MODEL-082: A headless run can use Claude tokens, each its own account

On a machine with no Claude login, a headless run can use long-lived tokens that the person makes with Claude setup-token. Each token is its own account, and at a usage limit the run moves to the next (PI-MODEL-001, PI-MODEL-058). Flywheel carries them only in the run's one-use auth snapshot, for the Claude engine only. A profile with a pasted token uses that account instead (PI-MODEL-112). No agent shell command inherits them, and no log or stored session holds them. The same OS user can still read the engine's startup environment, so the sandbox and the tokens' lifetime bound them.

## PI-MODEL-070: Anthropic Subscription is an ordinary provider that is on by default

Every surface that names the provider, such as Authentication, Settings, Doctor, notices, and the auth command, calls it Anthropic Subscription. The provider is on by default, needs no install, and turns off and on from an ordinary Settings row that asks nothing. The engine never updates itself or downloads anything, so a new engine comes only with a new Flywheel release. When enabled and eligible, this provider is the first provider route for Claude models, within account availability, included-capacity ordering, and paid-use consent.

## PI-MODEL-071: Flywheel's Claude engine and the person's own install never interact

The provider works the same whether or not the person has a separate install of the Claude engine, and it never uses that install. Flywheel's engine reads and writes nothing that belongs to the person's install or to the project's Claude configuration, such as settings, logins, hooks, instruction files, caches, or logs. Neither engine sees or signals the other's processes, and the person's install finds nothing of Flywheel's engine. The machine's Claude policy, which an administrator sets for every Claude install on the machine, applies to both.

## PI-MODEL-094: Gemini through an Antigravity login

The Google Antigravity provider serves Gemini models on a person's Antigravity plan through the Antigravity engine that ships with Flywheel. The engine runs and keeps each Google sign-in, and Flywheel never reads its token. The engine never uses the person's own Antigravity install or settings. A request never moves from one Antigravity account to another. When an Antigravity account cannot serve, the request moves to another provider.

## PI-MODEL-096: Google Antigravity is off until the person turns it on

Its module is off by default. Turning it on in Settings shows a warning that Google has suspended accounts used through other coding agents, and it turns on only after the person confirms. While it is off, Flywheel neither signs in nor starts the engine, except to sign a kept account out when the person deletes its profile, and no request uses an Antigravity account.

## PI-MODEL-072: A Claude login shows its sign-in page, its account, and its state

In every client, a Claude browser login shows the sign-in page and a field for the code that the page shows or for a setup token. Each account row shows the account's email address and, when the engine names it, its plan. An account of a setup token shows the token's last four characters instead. When the engine cannot read an account's login and has sent no request, Flywheel silently sends the request once more on a fresh engine. When Claude refuses a login, or a fresh engine also cannot read it, the row and one notice say so.

## PI-MODEL-073: A failed Claude engine is reported once and recovers

When the engine exits while it serves a request, the row and one notice say so, and Flywheel starts the engine again for the next request. When the engine cannot start on this machine, the request goes to the next route at once. The row and one notice then say that the engine cannot start and how to repair the installation. When the engine runs but cannot reach Claude, the message names the connection and never a sandbox or the installation. A request that the account then serves clears the row and the notice.

## PI-MODEL-074: A refused Claude login asks once in each project to log in again

When Claude refuses an account's login, every interactive run, workflow agent, and subagent that needs the account waits, and every client asks once in each project: "Log in again?" The question names the account and profile and says that this project's runs wait and that declining ends them. Yes starts that account's login, and a successful login to the same account continues this project's waiting runs with the exact request that failed. No, closing the question, a failed or cancelled login, or a login to a different account ends the waiting runs with their original login error.

## PI-MODEL-075: A refused Claude login never moves to another account

Flywheel never retries a waiting run's request under a different account. Later runs that meet the same refusal end with the login error without another question, until a successful login or a served request on that account clears the condition in their project. Headless tasks and stdin/stdout sessions fail at once with the login error instead of waiting or asking.

## PI-MODEL-076: Each project waits for a refused Claude login on its own

The login question and the runs that wait for it belong to one project. A login in one project continues another project's waiting runs only after that project's question is answered or its next request on that account is served. Stop ends one waiting run at once and leaves the other runs that wait for the account.

## PI-MODEL-077: Doctor reports the Claude engine and each login

The doctor command reports where the engine is, the version that the engine states, and each account with its plan, its status, and how its last request in this process ended. For each account it names the login folder and where the token is kept, and a login folder that serves no account says what it holds. The doctor command never shows a token and never reads the engine's credential file. An engine that does not run asks the person to reinstall Flywheel, and a Linux login without a token asks the person to log in again.

## PI-MODEL-078: Claude extra usage pauses an account while paid use is off

A Claude usage-only enterprise account uses its normal metered billing without a paid-use question. For an account with included usage, Flywheel asks the paid-use question when the engine records that extra usage can bill the account. While paid use is off, Flywheel keeps the answer of a request that extra usage served, or that included usage did not visibly serve, and then stops using that account. It holds the account until its included usage resets, or for a few minutes when no reset is known, and one notice names the account and says where to allow paid use.

## PI-MODEL-079: The Claude engine keeps Flywheel's tools, text, and effort

The Anthropic Subscription provider keeps Flywheel's tool capabilities, tool execution, and the person's message text unchanged. A request at reasoning effort off uses the model's own off mode, as on the Anthropic API-key provider.

## PI-MODEL-080: Claude routes give the model the same environment facts

At the start of each conversation context, the Anthropic Subscription and API-key providers give the model reminders of the working directory, git state, model, knowledge cutoff, and local date. They also state the platform, shell, and operating-system version of the computer or cloud machine that runs the agent's commands. Later reminders state each change of working directory, git state, model, or local date. Each engine request states the environment once, also after rotation and at each hosted agent dispatch. For a cloud agent, a Claude login's engine also states the project's computer, and the reminder says that the machine counts.

## PI-MODEL-093: Every route states the date on which the context opened

On every route, the system prompt states the date on which the conversation context opened, and a reminder states each later date. The local date matches the Claude engine's, in the TZ setting's zone on macOS and Linux and the system zone on Windows.

## PI-MODEL-091: Every route names the model that serves the request

On every route, a reminder gives the model the name, knowledge cutoff, and context size of the model that serves the request. A later reminder states each change of model or context window. A fallback after partial output names the new model.

## PI-MODEL-090: Reminders stay out of the transcript, and a request reads only its own model's reminders

Reminders stay in model history and out of the transcript, and the view of what a session sends shows them. They survive resume and forks, reset with the active context, and stay across a provider or model switch. A request reads a reminder that names a model only when that model serves the request.

## PI-MODEL-081: Context text from the Claude engine stays out of the transcript

On a Claude login the engine gives the model the account's email address, which Flywheel does not record and the API-key provider never sends. A shared Claude engine also gives each agent the engine's identity line, agent instructions, environment, and resume lines. Flywheel records these in that agent's history, out of the transcript, and the view of what a session sends shows them. The engine can name another shell than the one that runs the agent's commands, such as bash on Windows with Git for Windows. What Flywheel states about the shell is the authority.

## PI-MODEL-028: A workflow file can set each agent's default model

A workflow file or its launch can set the model, the effort, or both as an agent's default for the run. Fields that neither sets follow the current settings of the run's auth profile, also after Resume. Model availability or an unsupported effort never refuses a launch, and a default effort stays in force when its model is unreachable.

## PI-MODEL-040: A workflow agent's own settings come first when its model resolves

Each request from a workflow agent resolves its model and effort from that agent's own settings and the current settings of the run's auth profile. The narrowest setting that a person saved, for the agent or its workflow, wins as a whole. Then come the workflow's default for that agent, the profile's persona or Workflow Agent setting, then the role's coded preferences and tier. A setting that names only an effort keeps the default model. The session that launches a workflow never chooses an agent's model.

## PI-MODEL-041: Briefs have no model defaults

The default model picker does not list briefs. A defaults save to a brief is refused with guidance to set the Workflow Agent default or the agent's own session setting. A profile setting for a brief never applies. Flywheel warns about it, and removes it the next time that it lists the model defaults. The Workflow Agent picker saves to the profile and has no Inherit row.

## PI-MODEL-042: A model change in a workflow reaches only the sessions that inherit it

A person can override any agent's model and effort, including file defaults. The workflow card lists each declaration once with its effective pair, even before it starts. Simple phases omit duplicate headings. Only personal overrides show Set by you and enable Reset. A choice there applies across items, rounds, and retries for that declaration. Running sessions follow workflow changes only while they inherit. An edit in an agent's view changes only its session; choosing inheritance restores the workflow's choice. Resume and recovery keep session choices. A fresh retry or round uses the workflow's current choice.

## PI-MODEL-043: Workflow surfaces show each agent's effective model

The workflow card, the workflow view, and each agent view show each agent's current effective model and effort. An edit in an agent view updates that agent's card row at once. A launch reports each agent's current selection, or that no model is reachable or that access is still being checked.

## PI-MODEL-029: An agent can list the models its session can use

An agent can list the models that its session can use now under the active profile, with each model's provider, release date, knowledge cutoff, prices, supported efforts, and tier role. For first-party models released in the last six months, the list also gives quality, speed, and cost tiers from 1 to 10 for each effort. Flywheel derives these tiers from current public benchmark data, so a new model can gain tiers without a Flywheel update. The list never shows raw benchmark scores, and asking for it never changes the cached prompt prefix.

## PI-MODEL-030: The Benchmark Judge setting is listed only with development tools

The model settings list the Benchmark Judge role only while the development module is on. A model set for that role stays saved while the module is off or absent, and applies again when it is back on.

## PI-MODEL-031: Agents handle content refusals privately

Flywheel handles content refusals privately, including after restart. When a provider stops a reply, the agent keeps completed work and gets guidance to try a different permitted approach. For refused input, Flywheel withholds each identified part or, if unidentified, the latest tool calls and results once. They stay withheld on every provider. The agent never repeats the refused action. Only a stuck agent asks how to proceed and may suggest changing models. A child waits for its parent’s reply. The main agent uses Ask User. If the provider prevents even that reply, Flywheel reports the blocker once.

## PI-MODEL-032: The environment and the project select the auth profile

Flywheel uses the auth profile that the auth profile environment setting names, by exact ID, else by unique display name, else by ID, the last two in any letter case. Otherwise it uses the current project's bound profile, then the last profile chosen for new sessions, then Default. A profile named by the environment applies to that process only and never changes a saved choice. While the environment names the profile, that process cannot switch to another profile or delete the named one. A project's profile binding is private to the person's account and is never stored in the project.

## PI-MODEL-100: Available models opens the account's model list

Every client opens Available models from Settings, Models, Authentication and the available command. Authentication opens the selected account. Other entries ask which account when several are connected. The editor names the profile and account. Changing availability does not assign a model to a role.

## PI-MODEL-101: Profile controls identify their target

Profile controls show and edit the same profile. They start with the open session's profile, otherwise the effective default. People pick a profile directly and see any override before saving.

## PI-MODEL-033: A session keeps the auth profile it uses

Each session keeps the auth profile it started with until the person switches that session to another profile. Changing the default profile, or launching with a different profile in the environment, does not change a saved session's profile or its model roles. Switching a session's profile applies that profile's models to the session at once. Work already in progress finishes with the profile, credentials, and model access it started with.

## PI-MODEL-034: Sign-in from any client signs in the machine that runs the runtime

Signing in, disconnecting, or renaming an account changes the attached runtime's accounts, never those of the person's device. A terminal or phone shows the sign-in link. A terminal opens it on the person's computer, even when the runtime runs elsewhere. If the browser can return to Flywheel, nothing needs pasting. Otherwise the client takes the code the page shows. If the last page cannot load, it explains how to paste the whole address from the browser's address bar. For a device-code sign-in, the client shows the code to enter on the provider's page.

## PI-MODEL-035: An API key for another provider is refused

When a person enters an API key for a provider whose keys carry a known prefix, and the key carries another installed provider's prefix, Flywheel refuses it. The refusal names the provider that the key belongs to. A key with no known prefix is accepted, and a provider whose keys carry no known prefix accepts any key.

## PI-MODEL-036: Custom OpenAI-compatible providers come from configuration

A custom OpenAI-compatible provider declared in the configuration file is on with no toggle or Settings row. Its entry states the endpoint, an optional models.dev identity, and the API: Chat Completions by default, or Responses. Its models are those the entry lists, else those the endpoint reports. The entry can state the efforts, context window, and output limit of one listed model, or of all that models.dev does not know. The person adds its API key in Authentication, where an invalid entry shows as misconfigured, with the reason. Edits reach Authentication and new sessions, not open ones, without a restart.

## PI-MODEL-097: Self-hosted servers need only their address

A local provider declared in the configuration file with only its endpoint address turns on a self-hosted OpenAI-compatible server of any engine. It needs no API key and no sign-in, and Authentication shows that it needs no key. Its models are those the server reports, unless the entry lists them. A file edit reaches new sessions without a restart, and an entry that fails a semantic check shows in Authentication as misconfigured, with the reason.

## PI-MODEL-098: Authentication adds a server from its address

Authentication offers to add a server, suggests one that answers on a usual local port, and takes any address. When the server asks for an API key, the same form asks for it. Flywheel finds out which API the server speaks. It saves the entry and the key only after the server answers with its models, and shows them; otherwise nothing is saved and the reason shows. Disconnect removes a server's key and keeps its entry. Removing the row of a server without a key removes its entry. The command line offers the same add and remove.

## PI-MODEL-037: The automatic sign-in dialog never interrupts another dialog

When no provider is set up, the terminal opens Authentication on its own once each time it starts, and only when no other dialog is open. It checks again first and does not open when a provider was set up meanwhile. A message sent while no provider is set up is not sent: the terminal says why and opens Authentication. Authentication opened by hand always shows a fresh view.

## PI-MODEL-038: Free-plan accounts never rotate

Only paid subscription accounts rotate, and a free-plan account serves only while it is the only account of its provider in the profile. An account is free-plan only when its provider reports a free plan, such as ChatGPT Free or Copilot Free, and SuperGrok and Claude subscriptions always count as paid. A free-plan account beside another account of its provider stays connected but does not serve until it is the only one or its plan becomes paid, and Flywheel tells the person once. Its account row says why and offers to disconnect it.

## PI-MODEL-069: Sign-in keeps one free-plan account per provider

On every client and in the auth login command, Flywheel refuses a free-plan sign-in when the profile already holds an account of that provider, stores nothing, and says why. When Flywheel cannot read the plan of a new account in that case, it refuses the account the same way and says to try again later. A paid sign-in beside a free-plan account of its provider first asks: "This will replace your attached free subscription because we only allow multiple copies of paid subscriptions." Confirming stores the paid account and disconnects every free-plan account of that provider, and declining stores nothing.

## PI-MODEL-039: Every agent waits until its model can serve

When an agent's model is listed but cannot serve, the agent waits and continues on its own once it can serve. It checks again at a stated reset time, or soon when none is stated. It checks at once when a sign-in, a key, an account, a model setting, or a usage reading changes what can serve. An unattended Agent Client Protocol run does not wait for a spent limit (PI-AGENT-128). A runtime-served wait continues across a restart, an unexpected exit, a reboot, or sleep, also when no client shows the session, and reopens a closed project.

## PI-MODEL-095: An unknown model id fails at once

A model id that no provider catalog lists is a configuration error. Its agent fails at once, before it sends a model request, and the error names the id. When a listed model is not available from an account now, the agent waits as PI-MODEL-039 and PI-MODEL-087 state.

## PI-MODEL-063: Capacity wait status and end

While an agent's model cannot serve, every client shows "Waiting for model capacity" with the model, the cause, and when the agent tries again on the reader's clock, also after a restart. The notice names a child agent and calls the person's own session "This session". For a rate limit or outage, it adds the HTTP status and the server's text. An interrupt ends the wait and leaves the agent idle, and a person's message starts a turn at once. A Cancel ends the child for good. A headless task waits only while its process runs and before its deadline.

## PI-MODEL-088: A usage reading corrects a spent account's reset time

The time until which Flywheel passes over a spent account only spares requests while nothing newer is known. Every usage reading checks it: the reading at startup and each refresh in Usage. When a reading taken after the account was marked spent shows capacity in every window that covers all its models, the next request can use that account at once. A model refused by its own window stays held until a reading shows capacity in every window.
