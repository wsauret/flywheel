<coding_guidelines>

# Flywheel CLI - Agent Instructions

**Runtime:** Bun (not Node) | **TUI:** OpenTUI + SolidJS | **Config:** TOML
**SolidJS requires the `"browser"` export condition.** `bin/flywheel` handles this via `bun --conditions=browser`.

This file is the complete guide for contributors. The maintainer also checks out a small private companion repository at the gitignored `private/` folder of the clone. Its @private/AGENTS.maintainer.md adds the rules for the maintainer's checkouts, publication, and release readiness. That import is optional: a contributor's checkout has no `private/` folder, the import then loads nothing, and every rule a contributor needs is in this file.

## 1. Hard Rules

- MAXIMIZE *ELEGANCE*, NOT MINIMIZE CHURN! THIS IS THE MOST IMPORTANT PRINCIPLE FOR EVERY DESIGN! Always pick the design that maximizes elegance no matter how big the refactor. Better now than months down the line when there are even more dependencies in place.

- **Performance: defer work, then get ahead of the user. Give their next action priority over the background work.** This applies to every change. A faster first screen that moves the same wait to the next interaction is not a speedup (PI-INTERACTION-217, ARCH-RUNTIME-087).

- `docs/elegance.md` is Flywheel's canonical project-specific definition of elegance and the rubric for architecture audits. Read it in full when judging whether the project is maximally elegant. This file operationalizes much of that standard for coding agents, but not in full.

- Handle only reachable states. A state is reachable when a person or an external producer can cause it through a supported entry point: a client surface, the CLI, the published protocol as shipped clients use it, or an external boundary such as a provider stream, a subprocess, or the file system. A state that only a direct internal call or a test fixture can create is hypothetical: add no code for it, and do not treat a test that asserts it as a product requirement. Before you call a failure a regression, trace how a person reaches it. When a test fails on a state that no person can reach, rewrite the test around the reachable flow instead of changing the product.
- This repository opts into the living product-intent authority indexed by `docs/product-intent/README.md`. Before changing or judging user-observable Flywheel behavior, read the index and the relevant domain file. A conflict with the persisted corpus is a bug or blocker, unless the person states a different intent; then the corpus changes to match it.
- Before judging whether a subscription route follows its provider's terms, read `docs/provider-terms.md`. This covers the Claude engine route, the sign-in client IDs, the request headers that identify a client, and the use of several accounts of one provider. Flywheel follows precedent: a practice that widely used open-source agents ship publicly is acceptable. The page's section "How a review uses this page" lists the practices that the maintainer settled on that basis. A review or an audit never reports one of them as a finding, a blocker, or a risk, also when it finds provider terms that the page does not quote. Only the reopen events that the page names reopen a question.
- Repository code, comments, and documents name no other coding-agent harness. `docs/provider-terms.md` is the one place that names such projects as precedent. Credit for borrowed work goes in `THIRD-PARTY-NOTICES.md` and the license bundles, and a file or directory that a notice cites by path keeps its upstream references. The only other names allowed are external identifiers that Flywheel must spell exactly to interoperate, such as an environment variable, a header, or a model id, and benchmark arms that run another harness as the comparison treatment. `README.md` and the website home page `website/src/pages/index.astro` may name other harnesses, because they market Flywheel to their users.
- This repository opts into the living architecture-intent authority indexed by `docs/architecture-intent/README.md`. Before changing or judging Flywheel's internal organization, read the index and the relevant domain file. A conflict with the persisted corpus is a bug or blocker, unless the person states a different intent; then the corpus changes to match it. `docs/terminology.md` is the lexicon for Flywheel's terms.
- Neither corpus is complete. When no statement covers a behavior or a rule, the missing statement is a question for the maintainer, not a "no". Ask, and add the answer as a statement with the effect `new`.

- Chat captures design intent (PI-AGENT-003, ARCH-AGENCY-015), every implementation route returns a first draft (ARCH-AGENCY-020), and the agent that holds the intent revises the draft from its recorded deviations and the review's findings until it realizes the design, adding nothing beyond it (ARCH-AGENCY-021, ARCH-AGENCY-023, ARCH-AGENCY-024). Read `docs/architecture-intent/agency.md` before changing any implementer prompt, dispatch prompt, or result contract (ARCH-AGENCY-026).

- Make every edit in a Git worktree beside the clone, never in the clone's own checkout, which only follows its published branch. This includes the edits that a chat makes itself. How you divide work among worktrees is your choice; keep parallel work in parallel. The agent that creates a worktree publishes from it, brings the clone's checkout to the published tip, and removes it. Do not mention worktrees to the person (PI-AGENT-178, ARCH-DIRECTORIES-016). A Flywheel chat loads the `worktree-lifecycle` skill for the method.

- Every commit message follows this repository's changelog contract: `<type>(<scope>)?: <subject>`, with an imperative, lowercase subject. Reserve `feat`, `fix`, and `perf` for observable shipped-product outcomes, with subjects that stand alone as release notes. Use `chore` for CI, release-process, and repository-tooling work, including speed improvements. The other types are `docs`, `refactor`, `test`, and `release`. About 72 characters is a readability target, not a limit. Add a `Changelog:` trailer when the engineering subject differs from the user-facing sentence. For a breaking change, put `!` after the type and add a `BREAKING CHANGE:` paragraph that states what breaks and what the user must do. Group one complete user-visible unit per commit, including its supporting tests and refactors. The body of a fix names the intent statement that the fix restores, and the body of a commit that changes a statement names its identifier. `bun run hooks:install` turns on the `commit-msg` hook, which refuses a message that breaks the format. `bun run release` writes the public release notes only from commits whose header parses, so a header that does not parse is a release note lost.

- **The person reads decisions, not lines.** The body of every commit ends with a paragraph of `Decide:` lines: one line for each point that the person must judge, in plain words, or `Decide: nothing`. Only four kinds of points qualify: a changed money, tax, trading, price, metric, or matching result; stored data that is deleted or converted; access or secrets; and behavior that no available check could prove. The paths that a change touches never decide it. The final reply of the chat repeats the lines and states what was checked and what was not. A chat gives the lines to the `ship` agent, which copies them. Release notes leave them out. Outside contributors do not need them.

- Startup responsiveness is load-bearing. Keep first-frame rendering, prompt input, and chat runner readiness free of noncritical synchronous work and contention. Defer optional initialization, maintenance, preloading, and views through owned background or lazy execution with contained failures. A change that can affect startup must pass `bun run test:perf`; a measured startup regression greater than 20% is never acceptable.
- Interactive clients attach through the one resident `flywheel serve` account service. It is the only production serving owner, opens isolated project compositions on demand, and owns dormant remote wake. Do not add per-project server rendezvous, serving processes, launch aliases, or a second remote coordinator.
- Local token counting uses the one committed universal tokenizer asset. Release and readiness rebuild it once from source, verify it, and reuse it in every archive. Each archive places it in the native directory of the immutable build, and the runtime loads it lazily from there. Ordinary development, startup, and token counting require neither Rust nor a tokenizer network request.
- Durable user state outlives the binary. Every change to an on-disk format, a config key, a model or provider identifier, or an auth credential shape ships in the same unit with a conversion from the previous shape, a comment that names the last release that wrote that shape, exactly as `Compatibility: last written by v0.1.7.`, and a test that feeds the previous shape. A conversion is removed one month after the first release that no longer writes the old shape (ARCH-BOUNDARIES-005); `bun run check:compatibility` finds that release from the comment, and it fails `bun run release` and `bun run readiness` when the month is over. `bun run lint` refuses a comment that states a removal date instead. A changed format of stored history is rewritten once in the project store when the project opens, through the migration engine, so readers know only the newest format and no reader of the old one is added (ARCH-SUBSTRATE-051). A reader that meets a shape it does not know says so in a warning and never silently discards or empties the user's state. Installing a newer release must never require a user to log in again or repair a file, and an update from a release that was replaced at most one month ago never requires a user to reselect a model (PI-UPDATES-003). A derived database that rebuilds from the store, such as the session-summary index, the conversation search index, or the projection fold cache, is not durable user state: it keys what it keeps by the code identity or version that wrote it, and an entry it cannot prove current is a miss that rebuilds, with no conversion, compatibility comment, or warning.
- Flywheel supports macOS, Linux, and Windows as first-class platforms. Preserve platform-specific workarounds unless the user explicitly authorizes changing that compatibility contract. Every repository-owned Bun process launch in production code, tests, scripts, and benchmarks must state `windowsHide: true`; Windows job-object, console-hiding, ACL, path, and process-tree behavior is load-bearing. Platform compatibility tests and guards are locked acceptance contracts: when one fails after a change, fix the implementation. Never delete, skip, weaken, or rewrite the expected behavior to make it pass. If the implementation cannot satisfy the contract, stop and report a blocker.

---

## 2. Skill Packages

The method for a task is not in this file. It lives in installed skill packages that you load with the `skill` tool. Your prompt lists every installed skill by trigger. Scan those triggers, load what the work names, then act; load before you plan, not after you are stuck. Never copy a skill body back into this file, a brief, or a persona.

Reusable skills and workflow guidance apply to any target repository. Keep Flywheel development stack, architecture, paths, and validation policy here or in the development module's skills. Generic guidance may defer to repository instructions when present; it must not assume those instructions exist. Product tool and workflow contracts remain in their owning reusable packages.

When adopting prompts from other sources, copy the source verbatim and then make Flywheel-specific edits. Inspect the implementation before any runtime probe.

Shipped agent prompts stay repository-generic and tell agents to search for prior work before they start. Rules against cheating belong only in benchmark prompts. Add no guidance about original games, DRM, copyright, trademarks, or copying existing works.

| Work in front of you | Skill |
|---|---|
| Figuring out how to build, change, or fix something in Flywheel (a design taking shape) | `flywheel-design` |
| Designing, diagnosing, optimizing, or reviewing Flywheel performance, including startup, latency, scrolling, and background work | `flywheel-performance` ([read the playbook](src/orchestration/modules/development/definitions/skills/flywheel-performance/SKILL.md) if absent from the catalog) |
| Writing or changing code to a spec | `implementation` |
| Behavior change that needs tests | `test-driven-development` |
| Something is broken and the cause is unproven | `systematic-debugging` |
| Judging a diff or plan and reporting findings | `code-review` |
| Writing TypeScript here: Bun APIs, strict types, extraction | `typescript-bun` |
| TUI state: stores, signals, memos, effects | `solid-reactivity` |
| Async lifecycle: Effect services, typed errors, fibers, disposal | `effect-lifecycle` |
| Rendering TUI output: text, layout, selection | `tui-rendering` |
| Writing or reviewing a web client surface so it never flickers or moves the reader | `webview-rendering` |
| Planning or reviewing a rendered user-facing surface: layout, styles, theming, interaction states | `interface-design` |
| Verifying the installed binary against real input | `flywheel-uat` |
| Verifying the packaged VS Code extension in a live editor | `vscode-uat` |
| Verifying the web client in a browser, on the preview page or over the relay | `webview-uat` |
| Verifying the phone app in the iOS Simulator, in Safari or installed | `ios-uat` |
| Running a build, a test suite, a type check, a script that computes, or a container | `compute-offload` |
| Debugging a session from its facts and diagnostic records | `session-debugging` |
| A refactor that must keep behavior unchanged across a seam | `refactor-safety-net` |
| Auditing a skill package or workflow brief prompt | `skill-prompt-audit` |

Authored workflows follow the conditional references in `workflow-authoring` for specification, implementation, and review briefs. Each brief composes its reusable method owners.

Reaching a skill: `action:"load"` returns one skill's instructions and names the files it declares, and `action:"resource"` returns one of those files. Some briefs and personas declare the skills they need as `dependencies`, so that text already sits in your prompt; loading is still your job for anything the prompt did not compose. Its owning skill, workflow, or persona composes a dependency. A dependency states one method and the shape of its own report only, so every dispatch, routing, or synthesis decision stays with the definition that composes it. Skills are for agents: a person never types a skill. Everything a person runs is a built-in slash command, and a command that needs an agent method, such as `/experiment design`, starts that skill's method as the chat's next turn. Reusable Flywheel agent methods and the references their bodies include ship under `src/agent-skills/`; a method that only one module can run, such as `workflow-authoring` or `experiment-charter`, ships in that module's definition bundle under `src/orchestration/modules/<id>/definitions/skills/`, so it leaves the catalog when the module is off; a workflow states its own method in the inline briefs of its workflow file; Flywheel's own development methods (`flywheel-design`, `flywheel-performance`, `typescript-bun`, `effect-lifecycle`, `solid-reactivity`, `tui-rendering`, `webview-rendering`, `session-debugging`, `refactor-safety-net`, `skill-prompt-audit`, `flywheel-uat`, `vscode-uat`, `webview-uat`, `ios-uat`, and `compute-offload`) ship in the development module's bundle under `src/orchestration/modules/development/definitions/skills/` and exist only in a source run. External packages install from `~/.flywheel/skills` or the shared `~/.agents/skills`, and a skill added mid-session becomes available without a restart.

---

## 3. State Ownership

- Keep one source of truth per value. State drives effects, never the reverse, and everything downstream is a derived view (ARCH-SUBSTRATE-001).
- Add a runtime event to the `FlywheelEvent` discriminated union in `src/infra/substrate/events/events.ts` and update every exhaustive consumer in the same change (ARCH-SUBSTRATE-010).
- Name events with lowercase dot-delimited domain and action segments, such as `agent.run.started` (ARCH-NAMING-007).
- Producers emit raw events; subscribers filter (ARCH-STRUCTURE-007).

### Session Lifecycle

- Persist only `active | inactive`. `SessionManager` is the sole authority for persisted lifecycle state and session relationships, and every transition goes through `SessionManager.updateLifecycleState()` (ARCH-SESSIONS-003).
- Keep workflow terminal state (`paused | completed | failed`) in committed `workflow:<sessionId>` control, never in session metadata or workflow-view state (ARCH-WORKFLOWS-006).
- The session store owns the active runner pool and the runtime projection: output blocks, tokens, cost, and the derived `activity` axis. It has no persisted lifecycle state and no workflow-result authority (ARCH-SESSIONS-002).
- The UI derives `sessionState()` from the protocol-fed session catalog and never reads `SessionManager` or the session store directly (ARCH-PROTOCOL-002).
- Attach the runner of a session open in a client tab eagerly on open and again on every reattach; attaching never resumes a turn (ARCH-SESSIONS-038). Recovery continues work cut by an exit even without a client. A deliberate interruption stays interrupted, and completed workflows remain viewable history (PI-INTERACTION-042, PI-INTERACTION-102, PI-INTERACTION-022, ARCH-SESSIONS-039).
- Delete is an action, not a state. Add no `archived` or `trashed` states (ARCH-SESSIONS-003).
- Never add status fields, shadow signals, or new state stores. Read lifecycle from the owning projection (ARCH-SUBSTRATE-001, ARCH-SESSIONS-003).

---

## 4. Boundary Discipline

- Be liberal at external boundaries and strict inside Flywheel. A boundary adapter normalizes external input (user config, provider streams, LLM tool-call arguments, network responses, SDK callbacks, CLI subprocess output) once into Flywheel's canonical typed shape, or surfaces a clear typed error (ARCH-BOUNDARIES-001).
- Use `safeParse` only for external-boundary normalization or the reviewed historical recovery boundary. Use `parse` for all current writes, workflow control, and post-recovery execution (ARCH-BOUNDARIES-001).
- Never put `.default()` on a schema field that the current producer always sets (ARCH-BOUNDARIES-004).
- Read history through the one strict-first recovery boundary, whose recovered history feeds both transcript display and provider API context (ARCH-SUBSTRATE-012). Recorded tool results remain context and are never redispatched (ARCH-SUBSTRATE-038).
- Keep unreadable bytes immutable. They never block workspace startup, other sessions, or future appends; only a project-wide SQLite or project-directory open failure is a startup failure (ARCH-SUBSTRATE-013). A chat is deleted for its format only when it holds a version on the declared retired list, never because a read failed (ARCH-SUBSTRATE-052).
- Hold secrets (API keys, OAuth tokens, credentials) as `Redacted.Redacted` everywhere in memory. Unwrap with `Redacted.value` only at the provider-call adapter or one explicit serialization boundary through a plain `to*`/`from*` DTO, and never put a secret in logs, traces, errors, or snapshots (ARCH-BOUNDARIES-009).
- Keep provider attribution and session identity in fields separate from prompt-cache keys. A cache-disabled request, including compaction, keeps the session headers it needs and emits no prompt-cache key (ARCH-PROVIDERS-026).
- Prune model config only against the complete authoritative schema or registry, never the slots of a partial read. Correct destructive pruning at its completeness boundary; never disable pruning (ARCH-RUNTIME-069).

---

## 5. Validation

**Always use `bun run` scripts - avoid invoking tools directly.**

**A dependency change ships whole.** A unit that adds, removes, or upgrades a package commits `package.json` and `bun.lock` together, and its handoff to the user states that checkouts need `bun install`.

**Never set an outer shell or tool timeout on the repository's core `bun run` validation commands, including `test`, `lint`, `check:*`, and their focused variants.** These scripts own their failure aggregation, diagnostics, and hang guards. Let them finish so they can report every failure. If a command does not settle, inspect its live output and process state, then stop it only after identifying the hang; do not use a speculative deadline that can discard the final report.

**`bun run lint`, `bun run test`, every `bun run test:integration:*` mode, and `bun run test:perf` go through one validation lane per user per machine.** The lane admits two of the larger runs at a time, in arrival order: lint, and a unit test run of more than 20 test files. Each of them uses about half of the cores. A unit test run of at most 20 test files uses one worker and does not wait for the larger runs. An integration mode or `bun run test:perf` runs alone: it waits for every earlier run, and every later run waits for it. Never bypass the lane by invoking the underlying runners or `bun test` over the whole suite directly.

**Choose where the agent runs before deciding where to run a command.** With cloud agents enabled, let Flywheel place eligible subagents and workflow agents on cloud machines. An agent on a cloud machine runs its builds, tests, and checks directly there. Do not send them through the project's compute host. Request the project's computer only for work that needs it or when the person asks.

**For the main chat and agents on the project's computer, offload expensive commands.** Check `git config --get flywheel.computeHost`. If it prints nothing, run commands here. Otherwise use the configured host. `bun run lint` and `bun run test` runs of more than 20 test files go there by themselves, in a Linux copy of your exact working state, and take turns in a lane of the host. `--here` keeps a run on this machine. Send every other build, check, test, and script with `bun run offload <command...>`, which needs no installed packages here. This machine keeps edits, Git, small reads, checks that end in a few seconds, and the exceptions that the `compute-offload` package lists. Load that package before the first such run.

**Run the full unit suite once per unit of work, at the end.** A full run loads about half of the machine's cores and holds one of the lane's two places, so it slows or blocks other sessions.

1. While you work, run only the relevant tests. `bun run test --related` selects them from your changes since `origin/main`: each test file that you changed, and the test files closest to each other changed file in the import graph. It lists each changed file that no test imports, such as a file that a test reads from disk; name the tests of that file by path. `bun run test <paths>` runs only the files and directories that you name, and the two forms combine.
2. Run `bun run test` without paths one time, after the implementation and the review fixes are done and your branch is on the freshly fetched destination tip. This run finds the regressions in tests that reach your change only indirectly.
3. If that run fails in a test that you had not noticed, fix the cause, then run only the failed test files again, by path. If the fix changes product code, add `--related`. Do not run the full suite again.
4. If the destination moves again before you push, rebase and run only `bun run test --related`. This rule takes precedence over a skill that tells you to run every gate again after a rebase.

**Run `bun run check:architecture` before each publication, on the tree that you publish.** CI runs it on every push to `main`, and `bun run lint` does not include it: its compiler process needs about 6 GB of memory, which does not fit beside lint. So run it after lint ends, never at the same time. It takes about 40 seconds on an idle machine with four cores, and some minutes on a loaded one. A rebase that brings in new or moved files can add a finding that neither side had, so run it again after such a rebase.

Validate ordinary changes with unit tests and a focused end-to-end script that exercises the changed behavior through its real boundary. Write temporary scripts in the session scratchpad and run them outside the shared validation lane. Do not wrap an integration suite in a script to bypass the lane. Run integration suites rarely, primarily for release readiness, not as routine proof that a change works. Outside release readiness, run one only when explicitly requested or when a named evidence gap cannot be closed by unit tests and a focused script. Explain that gap before occupying the lane.

Launch a scratch script that imports `src/` with `bun --env-file=.env.test`, or call `Log.suppress()` in it, so its diagnostics stay out of the person's account log.

| Command | When to run | What it does |
|---|---|---|
| `bun run test --related`, `bun run test <paths>` | While you work, and after each fix | The tests closest to your changes (`--related=<ref>` compares with another ref than `origin/main`), or only the test files and directories that you name |
| `bun run test` | Once per unit of work, at the end | Full unit suite |
| `bun run test:integration:no-api` | Release readiness; rarely for an explicit request or an evidence gap that focused checks cannot close | Every file under `tests/integration/` except `providers/`; needs no credentials and costs nothing |
| `bun run lint` | Before committing a unit | TypeScript for `src` and separately for `tests`, `scripts`, and the benchmark tooling, oxlint including SolidJS reactivity on the files that you changed since `origin/main` and the files that import them (`bun run lint --all` lints every file, as release and readiness do), unused exports, and the repository's own gates, such as the lockfile, layer boundaries, file and naming limits, client reads that would blank a surface (`lint:client-readings`), owned-process launches, and doc coherence |
| `bun run check:boundaries` | For fast feedback after adding/moving files; `bun run lint` includes it | Source-layer and client-host dependency enforcement, and the one owner of where a project's data is (`src/infra/platform/files/project-state-directory.ts`) |
| `bun run check:architecture` | Before each publication; for fast feedback after adding/moving files or changing module interfaces | Module cycles, tangles, field leaks, shallow modules, wide directories, and long files (ARCH-STRUCTURE-045) against the known findings in `scripts/architecture-allowlist.ts` |
| `bun run lint:module-containment` | After changing a module, registry, module home, protocol domain, or fact family | Registry and home drift, foreign imports into module homes, and module-owned vocabulary outside its owner |
| `bun run test:perf` | After a change that can affect startup | Builds the host archive and measures startup (empty store, large store, and a remote first attach through a loopback relay) against absolute budgets and the published baseline in one run; startup regressions above 20% fail. Run it alone on the machine; a concurrent gate inflates both |

Quick and full release readiness run `bun run check:role-models` against the live models.dev catalog. If a newer version exists, show the affected roles and replacements. Ask the user whether to update the shipped defaults in `ROLE_MODEL_DEFAULTS`. Do not change them without approval. If the user declines, readiness stays failed. If the catalog cannot verify a preference, readiness stays blocked.

Run these commands bare. Do not pipe them through `head`, `tail`, `grep`, or any other output filter. They already pre-filter their output to failures, so read the complete output directly.

These gates bind the session that owns the change. A delegated subagent or workflow agent runs only the verification its brief names, when its work is complete, and runs a check again after it fixed what that check showed. A brief names test files or `--related`, never the full unit suite; the dispatching session owns the suite-level gates above.

| Tier | Location | Speed |
|---|---|---|
| Unit | `tests/unit/` | Seconds for the relevant files; the full suite takes much longer |
| Integration | `tests/integration/` | Minutes |
| Live UAT | `src/orchestration/modules/development/definitions/skills/flywheel-uat/SKILL.md` | Several minutes |

**Unit tests must NOT:** make API calls, spawn real processes, use `setTimeout` >30ms, drive the live TUI, create files in the project directory or under a literal `/tmp`, or leave anything in the temporary directory. Make temporary directories with `temporaryDirectories()` or `fileTemporaryDirectory()` from `tests/helpers/directories.ts`, which also remove them. Fake the network at the seam the product exposes, such as an injected `modelsClient`. A fake path uses a root that does not exist, such as `/scratch`. Any test that cannot stay fast and hermetic belongs under `tests/integration/`.

**Build isolation into every test and fixture.** Bun can run unrelated files in the same process. Each test must pass alone and in any order with other tests. Pair setup with cleanup when you write the test, before the first operation that can fail.

1. Scope spies to the test that needs them. In Bun, use `using warn = spyOn(logger, "warn")` inside the test. Otherwise, call `mockRestore()` in `finally`. `mockClear()` clears the call history but leaves the spy on the shared object.
2. Restore any process state you change, including environment variables, clocks, timers, and output streams. Use scoped disposal or `try` and `finally` so a failed assertion cannot leak state into the next test.
3. Stop background work and await resource cleanup before removing temporary files. For several resources, `await using cleanup = new AsyncDisposableStack()` lets you register each cleanup at setup and runs them in reverse order. If a command tested in the same process opens the global log, call `await Log.closeGlobal()` in its `finally` block before the temporary project goes away.
4. Under `jest.useFakeTimers()`, use `jest.runOnlyPendingTimers()` or `jest.advanceTimersByTime()`, never `jest.runAllTimers()`. A repeating timer of another file's leftover work keeps `runAllTimers()` running forever, and no test limit can end it.

When tests touch the same process state, run the affected files together with `TEST_SHARDS=1 bun run test <paths>` to check isolation. Fix leaks where the state changes. Do not rely on file order or separate workers.

A new test must protect behavior that no existing test already asserts; extend the owning test instead of adding a sibling. The `test-driven-development` package owns this authoring gate.

Fix all errors and warnings from `bun run lint` before moving on unless the failure is demonstrably unrelated to your current work.

Every lint suppression in production code must stay on one line and include `-- <reason>`. A suppression is boundary documentation, not a way to hide debt. Use `boundary:` when an external or runtime boundary makes the exception unavoidable.

The unit suite has no runtime limit. Do not measure, report, or optimize its total duration, and do not cut or merge tests to make it faster, unless the person asks. The maintainer audits the suite for bloat separately.

### Evidence and independent checks

For examples of checking a rule after each step in every ordering of two short sequences, see `tests/helpers/interleavings.ts` and its callers. They compare incremental state with fresh replay and check which subscribers receive each change.

A new client reading takes `brokenReadingRule` of `tests/helpers/reading-orders.ts` as its test. It runs the reading without rendering through every short order of choices, late and failed answers, Retry and connection drops, and names the first rule of PI-INTERACTION-298, ARCH-PROTOCOL-086 or PI-INTERACTION-036 that an order breaks. Write one thin adapter in the owning test file, and copy one of its callers, such as `tests/unit/tui/hooks/state/domains/create-workflow-domain-intake.test.ts`. A rule for every reading goes in the helper, never in a test of one screen.

Fakes can test how Flywheel handles an input. Source checks can guard architecture, provenance, or platform constraints. Neither proves what a real boundary does. Exercise that boundary before claiming its behavior.

During code review, use `reviewer-uat` if normal checks leave a specific user-visible cross-client, recovery, concurrency, or persistent-state interaction unproven. Give it acceptance criteria, changed paths, and runnable commands, not source or an implementation theory. Ask it to try one adjacent sequence that could disprove the claim, such as reconnecting before a write completes. Have it report the steps and observed state or the blocker. Respect its stop rules. This does not replace your own checks.

At release readiness, exercise related changes since the previous release together in one focused scenario. Use isolated installations of the affected clients where applicable. Compare the final state with the expected result in the readiness record.

Use existing review or fix records, not new logs or routine status reports:

- When both timestamps exist, record feedback time from the first edit to the first failure that demonstrates the target behavior. Exclude setup errors and whole-suite duration.
- For each confirmed defect first found after publication, link the affected revision and the reproducer. Do not infer why checks missed it.
- For historical replays, cite the check and the results before and after the fix. Count a detection only if the check fails for that defect before the fix and passes afterward. Keep missing evidence separate from misses.

### TUI Verification

Styled rendering tests inspect color and blink metadata, not only plain text.

After any change affecting behavior or rendering, verify the live TUI yourself and cite the observed pane output. Load the `flywheel-uat` package. It always drives the installed binary (`bun run install:local`), never `bun run dev` and never `bin/flywheel`, and a scripted regression harness does not substitute for it. If a change only touches internals with no user-visible TUI behavior, say why live verification is not applicable.

The `flywheel-uat` harness suppresses automatic auth and paid-use dialogs with `FLYWHEEL_TEST_SUPPRESS_AUTO_DIALOGS=1`, and a direct test launch of the TUI sets the same variable. Set `0` explicitly when testing automatic dialogs; never dismiss those questions as readiness recovery.

---

## 6. Writing Comments and Documents

- Everything you write should use the rules of ASD-STE100 Simplified Technical English so that it is clear and unambiguous.

- Let the code explain what it does. Do not restate obvious control flow or syntax in comments. Use comments to explain hidden context: rationale, constraints, invariants, tradeoffs, or surprising behavior.

- Document contracts at the boundary. Public functions and APIs should explain expected behavior, inputs, outputs, side effects, and failure modes.

- Prefer clearer code over more comments. Rename, refactor, or introduce better abstractions when the code itself can carry the meaning.

- Do not use emojis or em-dashes anywhere.

- When writing documents do not use artificial line breaks to wrap text, let it wrap naturally.

---

## 7. Module Boundaries

Source layers depend in one direction (ARCH-STRUCTURE-001):

```text
src/
  cli/             --> composition root, imports from everything
  infra/           --> shared foundation, imports only types from src/
  protocol/        --> published client contract, imports only from infra/
  workflows/       --> imports only from infra/ + protocol/
  orchestration/   --> imports from workflows/ + protocol/ + infra/
  tui/             --> imports from orchestration/ + protocol/ + infra/
```

- Import nothing from `src/` except `src/protocol/` in the three workspace members outside it (ARCH-STRUCTURE-001, ARCH-STRUCTURE-043, ARCH-PROTOCOL-003, ARCH-PROTOCOL-031): `webview/` (the web client, with host shells in `webview/local/` and `webview/editor/`), `vscode/` (the editor host, which takes the host contract from `src/protocol/client/`), and `relay/` (the phone host and the relay Worker).
- Take the web client's colours, font sizes, z-indexes, and container widths only from `webview/src/styles/tokens.css` and its width ladder (ARCH-PROTOCOL-064).
- Keep every client surface (terminal, desktop web, phone web, and editor) mounted while the thing it shows exists. UI state belongs to the surface and stays local, and network updates patch it in place (PI-INTERACTION-062, ARCH-PROTOCOL-062). Stability takes precedence over showing new data sooner. For the web method and guard tests, load the `webview-rendering` package before you change a web client surface.
- Render ordinary TUI action buttons with `src/tui/components/controls/button.tsx`, never a copy of its styling in a new clickable box; callers own actions, keyboard routing, and progress text. Tabs, selectable rows, header chrome, and transcript-inline Stop/Detach keep their specialized rendering (ARCH-PROTOCOL-065).

Each layer and module home owns one kind of concern (ARCH-STRUCTURE-002, ARCH-STRUCTURE-018, ARCH-WORKFLOWS-010), and each layer has one static module registry (ARCH-STRUCTURE-017):

| Module | Owns | Never contains |
|---|---|---|
| `cli/` | Entry point, wires all layers; kernel nouns, module nouns compose from the catalog | Domain logic, UI components |
| `infra/` | Logging, error utils, output blocks, events | Logic that imports from `src/` |
| `protocol/` | The published wire contract: schemas, `RuntimeProtocolRpc`, call policies, shared client core | Runtime composition, tool execution, rendering |
| `workflows/` | Definitions, compiler, raw XState control and verification, typed workflow facts, concrete attempts and projections, handoffs | Config, sessions, agent runtime, rendering |
| `workflows/output-contract/` | Output contracts of briefs: the closed field grammar, the compiler, the envelope and citation check, acceptance, rendering for later agents, and the output facts | A name-keyed contract registry, orchestration machinery, module-specific checks |
| `orchestration/` | Config, sessions, agent runtime, runners, worker spawning, workflow host wiring | Rendering, UI, hooks, XState policy |
| `tui/` | Shell, hooks, adapters, components | Domain logic, session CRUD, workflow control, workflow-view projection building |
| `protocol/modules/<id>.ts` | One module's cursor domains, snapshot and patch codecs, queries, mutations, and pure row selectors | Runtime state, Bun APIs |
| `orchestration/modules/<id>/` (or `orchestration/modules/<id>.ts`) | One module's descriptor, runtime, process service, tools, projections, facts, and command handlers | Rendering, another module's runtime |
| `tui/modules/<id>/`, `webview/src/modules/<id>/` | One module's strip, surfaces, and presence in that client | Domain logic, another module's views |
| `protocol/modules.ts`, `orchestration/credential-provider-modules.ts` with `orchestration/modules.ts`, `tui/modules.ts`, `webview/src/modules.ts` | The module registries: one static list per layer, with the orchestration list split so a login loads only the modules that claim a credential provider id | Module-specific branches |

**New code:**

- Make a new capability a module unless ARCH-STRUCTURE-008 lists it as kernel, and give it one line in each registry it reaches.
- The home for each kind of code (module protocol, runtime, and client homes; workflow templates with inline briefs and output contracts; hooks; runner stacks; migrations; skills) is the routing list in `docs/architecture.md` under "Where New Code Lives". Read it before adding a file.
- Module containment has no exceptions: a new capability adds its home and its declarations (ARCH-STRUCTURE-020). Module facts, retained history readers, and historical migrations compose from the installed catalog even while the module is disabled; new capability work composes from enabled admission (ARCH-STRUCTURE-029).
- The kernel owns migration ordering and workspace exclusion, not module transformations (ARCH-SUBSTRATE-045).
- Give each domain one home. Deep relative imports mean the file is in the wrong place; when a module moves, update every import, with no re-exports, bridge files, compatibility shims, or forwarding addresses (ARCH-STRUCTURE-003).
- Put a capability that exists only for developing Flywheel in `src/orchestration/modules/development/`, which a release never installs. Nothing in `src/` branches on `isDevelopmentBuild()` to expose a tool or a definition (ARCH-STRUCTURE-013).
- Add behavior by registration, not by editing a switch (ARCH-STRUCTURE-017). First-party modules and their tools register through `src/orchestration/modules.ts`, or `src/orchestration/credential-provider-modules.ts` for a module that claims a credential provider id, and one descriptor under `src/orchestration/modules/`. Commands register at the TUI command dispatch and controller boundary; the other registries are listed in the `typescript-bun` package.
- A module's optional per-runner runtime is constructed only while the module is enabled, and tool factories, exposure and execution gates, and prompt fragments read it through the module's typed handle from `{ kernel, modules }` deps (ARCH-STRUCTURE-027). A module's optional process-scoped service is declared the same way and built once per process in dependency order (ARCH-RUNTIME-048).
- State a condition that a person should see through the composition's notify seam, never by naming the `project-notifications` module (ARCH-STRUCTURE-034).
- Runtime and workflow hooks are typed callbacks on their owning boundary (ARCH-STRUCTURE-042). A hook that affects model-visible context or durable state must be inspectable and recorded (ARCH-CONTEXT-003).
- Register every projection's lifetime with `src/infra/substrate/projection/projection-registry.ts`, and never build one per call: wrap the construction in `heldProjection(reader, key, () => createEventProjection(...))`, where the key names the family and every id the factory closes over (ARCH-SUBSTRATE-016). `createEventProjection` initializes lazily on its first awaited operation, and rebuilding it discards its cursor and repeats history.
- Read a registered projection with `replay()`. Only an owner that feeds the projection itself through `apply()` reads `getState()` (ARCH-SUBSTRATE-016).

Advance derived state; never recompute it (ARCH-SUBSTRATE-017). A hot path is code that runs per store change, per stored-fact batch, per tick, per live subscription, or per member, item, or agent of a loop. Every hot path follows three rules:

1. Read the owning live state: the session store entry, the summary index and its pushes, or a registered projection through `replay()`. A new durable read on a hot path states, in a comment at the call, why no owner can serve it.
2. Do work bounded by the change, never by the number of members, items, or history entries.
3. Fold once, then advance. Never read an aggregate from its start and fold it again on a hot path, under any spelling: `createEventProjection`, `read({ aggregateId })` or `readSlice` with no lower position bound followed by a reduce, or a cache keyed by sequence that rereads everything when the sequence moves. A one-shot path (an explicit person command, a migration pass, recovery, startup) may read in full, but never once per item of a loop. Never add a hot path to the one-shot ledger `scripts/aggregate-read-allowlist.ts`.

A change to a hot path ships with a work-count test at its owner: drive N changes over M members and assert the reads or state requests per change, which must not grow with M or with history length. Count them with `countStateRequests` from `tests/helpers/state-requests.ts`. Wall time is not that test.

`bun run lint:projections` checks the projection and read rules from the syntax alone. The header of `scripts/aggregate-reads.ts` states what it cannot see; review the callers and use work-count tests to cover that.

---

## 8. Flywheel Invariants

No package owns these; they are this system's own substrate rules.

| Pattern | Instead | Statement |
|---|---|---|
| Deterministic work modeled as an executable workflow node | Typed XState control event and `workflow:<sessionId>` fact proposal; deterministic nodes never invoke a model | ARCH-WORKFLOWS-004 |
| Hand-extracting fields from the payload of a known fact | Decode the fact once via `parseProjectionFact`; read typed fields | ARCH-SUBSTRATE-011 |
| Parallel idempotency key / dedup record / attempt "resumed" marker | The event-sourced conversation is the ledger; a retry replays it, never re-runs | ARCH-SUBSTRATE-038 |
| A tool input schema whose root is a union (`oneOf`, `anyOf`, `allOf`) or anything other than one `type: "object"` schema | One flat object with a discriminating enum field such as `kind` or `action`; the handler enforces per-variant requirements; `materializeToolInputSchema` refuses any other root and the planner test materializes every registration | ARCH-TOOLS-003 |
| A raw external-process launch or shell wrapper in production code | `spawnOwned`, `runOwnedCommand`, or `openExternalUrl`; explicitly authorized survival uses only `src/infra/supervision/persistent/persistent-subprocess.ts` | ARCH-TOOLS-022 |

---

## 9. Session Folder Layout and Debugging

The data directory of a project is its entry `~/.flywheel/projects/<name>/`, or the `.flywheel/` folder of the project (ARCH-DIRECTORIES-040). Code gets it as `stateDir` and never joins `.flywheel` to a project path (ARCH-DIRECTORIES-003). Durable per-session state, including each conversation's typed checkpoint and every earlier version, lives in its `flywheel.sqlite` as facts; diagnostics are JSONL records under its `log/`. The session directory holds only the `owner.pid` lock and disposable `scratch/`. When debugging a session, start with `flywheel events search` (`bun run events:search` in the source tree).

### Restarting the Dev Service

A chat in a source checkout runs on the dev account service (`scripts/dev.ts serve`), which runs one source snapshot under `node_modules/.cache/flywheel/source/<digest>/` until it restarts. Only the first attach of a new dev client replaces it, so a long-lived dev service can run code that is days old and cannot read files that a newer build wrote. To compare, the running snapshot digest is in the command line of its `project-executor` process (`ps -axo pid,lstart,command | grep project-executor`), and the current digest is in the file latest.json of `node_modules/.cache/flywheel/source/`.

An agent can restart the dev service in place through its service manager. A person uses `/restart` in a terminal client instead. The restart stops every turn on that service, including your own: the runtime resumes your turn on the new build, and a running tool call is cut. So make the restart the last command of its tool call, with nothing after it, and check the result in the next call. Restart only when the person asks for it or approves it.

- macOS: `launchctl kickstart -k gui/$(id -u)/sh.flywl.flywheel.serve-dev`
- Linux: `systemctl --user restart flywheel-serve-dev.service`
- Windows: Task Scheduler does not start the service again after it stops, so ask the person to run `/restart` in a terminal client.

The installed service uses the labels without `-dev` (`SERVICE_NAMES` in `src/orchestration/app-service/account/installation/account-service-registration.ts`). After the restart, confirm that the `project-executor` process has a new start time and runs the digest that the file latest.json of `node_modules/.cache/flywheel/source/` names.

### Instrumentation

Instrument every decision so that a person can tell what happened, when, and why, and keep the logs storage-neutral. Every diagnostic record you add or touch follows these rules:

- One INFO record per decision, state change, or finished unit of work, with the evidence it rested on. Every kill, restart, refusal, replacement or update step, registration change, and exit is recorded once (ARCH-RUNTIME-076).
- Per-call, per-request, and per-iteration paths log at DEBUG. `loggedOperation` in `src/infra/diagnostics/operation-log.ts` writes a start and done pair as one done record with its duration, above DEBUG only past `slowMs` or on failure (ARCH-RUNTIME-076).
- No content in a record: ids, byte counts, hashes, and kinds only. Conversation text, tool output, prompts, and file content live in the project's `flywheel.sqlite`, which `flywheel events search` reads (ARCH-RUNTIME-075).
- Repeats coalesce: the first occurrence of a condition records, and later repeats become one count reported when the condition ends or changes. `coalesceRepeats` in `src/infra/diagnostics/repeat-coalescer.ts` does this, and an owner whose failures repeat routes them to it through the `onFailure` option of `loggedOperation` (ARCH-RUNTIME-077).
- `src/infra/diagnostics/diagnostics-registry.ts` decides every record family's tier: `info`, `debug`, or `notable`, which reaches the default level only for a record its producer marks failed or slow. `bun run lint:diagnostics` fails when a producer in `src/` and the registry disagree, and `tests/integration/local/diagnostics-volume-budget.test.ts` fails when steady-state log volume grows (ARCH-RUNTIME-078).

The folder layout, the fact and debug-log split, content-addressed tool text, the in-flight-state rule, the store maintenance commands, and the diagnostics mechanics are in `docs/architecture.md`, "Session Artifacts" and its "Diagnostics" part. Read them when adding per-session state, a fact family, or a diagnostic record. When debugging a session, load the `session-debugging` package.

</coding_guidelines>
