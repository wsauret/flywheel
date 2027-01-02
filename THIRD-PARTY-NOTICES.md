# Third-Party Notices

Flywheel is released under the Apache License 2.0 (see `LICENSE`). Parts of this repository are inspired by, adapted from, or include material from the following projects. Each copyright notice below is preserved as its license requires.

## Inspirations

Parts of Flywheel are inspired by these projects:
- **pi** (Mario Zechner), MIT License, Copyright (c) 2025 Mario Zechner. The ChatGPT backend transport shape, session-tree pending-write handling, and conversation recall rendering helpers were all helpful references.
- **opencode** (opencode contributors), MIT License, Copyright (c) 2025 opencode. The click-anywhere-to-expand behavior on collapsed tool output and diffs, and the provider-failure classification boundary shape were great ideas.
- **Codex CLI** (OpenAI), Apache License 2.0, Copyright 2025 OpenAI. The `apply_patch` planner in `src/infra/substrate/file-mutations/file-edit/` is derived from its apply-patch crate: the patch grammar and parser, the four seek tiers with first-match chunk application, the update derivation, and the end-to-end scenario fixtures under `tests/fixtures/apply-patch-scenarios/`, which are kept byte for byte. The paste-burst detection was also helpful, as were the backend wire-frame fixture shapes from its test suite.
- **Hermes** (Nous Research), MIT License, Copyright (c) 2025 Nous Research. The escape-normalized tier of the string edit planner is ported from its `fuzzy_match.py`. It also inspired the memory tool and store semantics, the skill lifecycle pruner, the self-improvement review and its prompts, tool-argument coercion and tool-name repair, tool-output budgeting, and the threat-pattern library.
- **condensed-milk** (tomooshi), MIT License, Copyright (c) 2026 tomooshi. Inspired the static-cutoff stale tool-result masking core.
- **OpenClaw** (OpenClaw Foundation), MIT License, Copyright (c) 2026 OpenClaw Foundation. Its TypeScript port of the Codex apply-patch parser and update derivation (`apply-patch.ts`, `apply-patch-update.ts`) guided the TypeScript patch planner in `src/infra/substrate/file-mutations/file-edit/`.
- **OMP / pi** (Mario Zechner, Can Bölük, and Stencil Labs, Inc.), MIT License, Copyright (c) 2025 Mario Zechner, Copyright (c) 2025-2026 Can Bölük, Copyright (c) 2026 Stencil Labs, Inc. Its proven display-prefix and uniform-indentation matching techniques informed the string edit planner.
- **Fast Agent**, Apache License 2.0. Its pure string replacement planning and non-overlapping replace-all behavior informed the string edit planner.

The MIT License text for the MIT-licensed projects above:

```text
Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE IN OTHER DEALINGS IN THE
SOFTWARE.
```

The Apache License 2.0 governing the Codex CLI and Fast Agent portions is available at https://www.apache.org/licenses/LICENSE-2.0.

## Adapted source files

These Flywheel files adapt source, tests, or text from the projects named. Each project's license text appears above, and the copyright lines are those given in the Inspirations section unless stated here.

- **Claude Code artifact page-design, diagramming, and data visualization guidance** (proprietary: "(c) Anthropic PBC. All rights reserved. Use is subject to the Legal Agreements outlined here: https://code.claude.com/docs/en/legal-and-compliance."): `src/agent-skills/page-design/references/method.md` copies the page design, diagramming, and data visualization guidance and `src/orchestration/modules/provider-claude-agent-sdk/definitions/skills/claude-artifact/references/claude-frame.md` copies the page contract of Claude Code 2.1.322 (commit 660928a5946898d0c8d3488f20dd9b0b2da4ec09) verbatim, both changed only as `src/orchestration/modules/provider-claude-agent-sdk/upstream-ledger.json` states, with the pinned source slices and document texts in `tests/fixtures/upstream/claude-artifact/` and the replacement ledger and drift test `tests/unit/orchestration/modules/provider-claude-agent-sdk/artifact-page-design-upstream-drift.test.ts`.

- **agent-browser** (Apache License 2.0, Copyright 2025 Vercel Inc.): `src/orchestration/modules/bash/definitions/skills/agent-browser/SKILL.md` adapts the [v0.45.0 discovery guide](https://github.com/vercel-labs/agent-browser/blob/f0a98351ec920bd826b22c98dacf8414f04b9832/skills/agent-browser/SKILL.md). Flywheel changed the catalog entry and installation instructions, added shell session guidance, and removed the list of other agents. The replacement ledger and drift check are in `tests/unit/workflows/built-in-skills.test.ts`.
- **OpenClaw** (MIT): the login-shell environment probe in `src/infra/environment/login-shell.ts` and `src/infra/environment/login-shell-path.ts`; the latest-modification scan in `src/infra/update/distribution/source-snapshot-content.ts`; the service reload handoff in `src/orchestration/app-service/account/installation/account-service-installation.ts`; the Windows Task Scheduler task definition in `src/orchestration/app-service/account/installation/account-service-registration.ts`; the systemd linger check in `src/orchestration/app-service/account/installation/account-service-systemd.ts`; the web serving token, CSP, HTTP, routing, and static-file handling in `src/orchestration/app-service/account/web-serving/` and `webview/local/token.ts`, with the source slices in `tests/fixtures/upstream/web/`, the drift check `scripts/check-web-upstream-drift.ts`, and its test `tests/unit/orchestration/app-service/web-upstream-drift.test.ts`; and the session-message result shape in `src/orchestration/agent-runtime/tools/sessions/message-session.ts`.
- **pi** (MIT, Copyright (c) 2026 Earendil Inc. for the Code Mode text and the review code): the review code at commit `ad57f345a454ce6934391f5ab11f51280e38eed7`, which is the unified diff parser in `src/protocol/git/diff/patch.ts`, the changed words in `src/protocol/git/diff/word-diff.ts`, the file tree in `src/protocol/git/diff/tree-model.ts` with its types from `contract.ts`, and the model text of review comments in `src/infra/substrate/events/message-text.ts`, copied from `patch.ts`, `word-diff.ts`, `tree-model.ts`, and the `commentsText` and `escaped` functions of `send.ts` in `apps/roam/plugins/vcs/` of pi and changed only as the replacement ledger in the drift test `tests/unit/protocol/git/diff/upstream-drift.test.ts` states, the comment placement in `src/protocol/modules/review/anchors.ts`, adapted from `anchors.ts` there, and the test cases ported from `patch.test.ts`, `word-diff.test.ts`, `tree-model.test.ts`, `anchors.test.ts`, and `send.test.ts` in its `test/` folder into `tests/unit/protocol/git/diff/` and `tests/unit/protocol/modules/review/`, with the source texts and the license in `tests/fixtures/upstream/diff-review/`; the Git reads of the review code at that commit, under the same license, which are the readers of Git's output in `src/orchestration/modules/review/git/git-parse.ts` and the new-folder rules in `src/orchestration/modules/review/git/new-folders.ts`, copied from `git-parse.ts` and `new-folders.ts` in `apps/roam/plugins/git/` of pi and changed only as the drift tests `tests/unit/orchestration/modules/review/git/git-parse.test.ts` and `tests/unit/orchestration/modules/review/git/new-folders.test.ts` state, with the source texts `upstream-git-parse.txt` and `upstream-new-folders.txt` beside them, the Git process rules in `src/orchestration/modules/review/git/git-run.ts` and the reads in `src/orchestration/modules/review/git/git-reads.ts`, adapted from `git-run.ts` and `backend.ts` there, and the test cases ported from `git-parse.test.ts`, `new-folders.test.ts`, and `backend.test.ts` in its `test/` folder into those drift tests and `tests/integration/orchestration/modules/review/git-reads.test.ts`; the serve lifetime holds in `src/orchestration/app-service/account/serve-lifetime.ts`; the Code Mode tool description, prompt guideline, script edit guidelines, input field description, and source grammar in `src/orchestration/modules/code-mode/tool-text.ts`, copied from `packages/codemode/src/discovery.ts`, `packages/codemode/src/source.ts`, `packages/coding-agent/src/core/tools/edit.ts`, and `packages/coding-agent/src/extensions/codemode/tool.ts` of pi at commit `8d3d0b452c1f4fabe4bdd277df1a5dc616523fc2` and changed only as the replacement ledger in that file states, with the source texts in `src/orchestration/modules/code-mode/script/upstream-text.json`, the license in `tests/fixtures/upstream/code-mode/` and the drift test `tests/unit/orchestration/modules/code-mode/tool-text.test.ts`; the script storage helpers in `src/orchestration/modules/code-mode/script/storage.ts`, adapted from `packages/codemode/src/runtime/prelude-source.ts` lines 42-43 and 373-435 of pi at that commit, with the source slices in `tests/unit/orchestration/modules/code-mode/script/upstream-storage.txt` and the drift test `tests/unit/orchestration/modules/code-mode/script/storage.test.ts`; the script options parser in `src/orchestration/modules/code-mode/script/source.ts`, copied from `packages/codemode/src/source.ts` of pi at that commit with the edits its header states; the result output budget in `src/orchestration/modules/code-mode/invocation/result-text.ts` and the `text()` item labels in `src/orchestration/modules/code-mode/result-format.ts`, adapted from `packages/coding-agent/src/extensions/codemode/execute.ts` of pi; the script result fields of the shell tool in `src/orchestration/agent-runtime/tools/bash/bash.ts`, adapted from `packages/coding-agent/src/core/tools/bash.ts` of pi, and the script-call line that `src/orchestration/agent-runtime/tools/dispatch/tool-exposure-planner.ts` adds to the text of a tool with a script result, adapted from `describeScriptCall` in `packages/coding-agent/src/extensions/codemode/tool.ts` of pi; the MCP account and project configuration rules in `src/orchestration/modules/mcp/config.ts`, with the source slices and license in `tests/fixtures/upstream/mcp/` and the drift test `tests/unit/orchestration/modules/mcp/upstream-drift.test.ts`; and test cases ported into `tests/unit/infra/providers/llm/compute-cost.test.ts`, `tests/unit/orchestration/agent-runtime/llm/adapters/google/google-failure-signals.test.ts`, and `tests/unit/orchestration/agent-runtime/llm/adapters/chat-completions/openrouter-reasoning-details.test.ts`; the model provider adapters, wire conversions, and their helpers, adapted from `packages/ai` of pi, in `src/orchestration/agent-runtime/llm/adapters/anthropic/anthropic.ts`, `src/orchestration/agent-runtime/llm/adapters/anthropic/anthropic-usage.ts`, `src/orchestration/agent-runtime/llm/conversions/anthropic-messages.ts`, `src/orchestration/agent-runtime/llm/conversions/google-generative-ai.ts`, `src/orchestration/agent-runtime/llm/adapters/google/google.ts`, `src/orchestration/agent-runtime/llm/provider-description.ts`, `src/orchestration/agent-runtime/llm/adapters/chat-completions/chat-completions.ts`, `src/orchestration/agent-runtime/llm/adapters/chat-completions/chat-completions-messages.ts`, `src/orchestration/agent-runtime/llm/adapters/openai/openai-helpers.ts`, `src/orchestration/agent-runtime/llm/adapters/openai/openai-adapter-helpers.ts`, `src/orchestration/agent-runtime/llm/adapters/openai/openai-options.ts`, `src/orchestration/agent-runtime/llm/adapters/openai/openai-prompt-cache.ts`, `src/orchestration/agent-runtime/llm/adapters/openai/chatgpt-client.ts`, `src/orchestration/agent-runtime/llm/chatgpt-adapter-error.ts`, `src/orchestration/agent-runtime/llm/adapters/openai/chatgpt-adapter/request.ts`, `src/orchestration/agent-runtime/llm/adapters/openai/chatgpt-adapter/transport.ts`, `src/orchestration/agent-runtime/llm/adapters/openai/chatgpt-adapter/sse.ts`, `src/orchestration/agent-runtime/llm/adapters/openai/chatgpt-adapter/types.ts`, `src/orchestration/agent-runtime/llm/adapters/openai/chatgpt-adapter/websocket.ts`, `src/orchestration/agent-runtime/llm/adapters/openai/chatgpt-adapter/websocket-session.ts`, `src/orchestration/agent-runtime/llm/routing/provider-availability.ts`, `src/infra/providers/llm/models/model-compat.ts`, `src/infra/providers/llm/json-parse.ts`, `src/orchestration/agent-runtime/llm/history/sanitize-unicode.ts`, `src/infra/providers/llm/models/llm-helpers.ts`, and `src/infra/providers/llm/errors/provider-error-diagnostic.ts`; the ChatGPT login input parser in `src/infra/providers/llm/access/openai-oauth.ts`; the GitHub Copilot base URL, client, headers, and device login in `src/orchestration/modules/provider-github-copilot/base-url.ts`, `src/orchestration/modules/provider-github-copilot/clients.ts`, `src/orchestration/modules/provider-github-copilot/headers.ts`, and `src/orchestration/modules/provider-github-copilot/oauth.ts`; and the adapter test cases in `tests/unit/orchestration/agent-runtime/llm/adapters/anthropic/anthropic-adapter-config.test.ts`, `tests/unit/orchestration/agent-runtime/llm/adapters/anthropic/anthropic-usage-accounting.test.ts`, `tests/unit/orchestration/agent-runtime/llm/copilot-headers.test.ts`, `tests/unit/orchestration/agent-runtime/llm/llm-converters.test.ts`, `tests/unit/orchestration/agent-runtime/llm/adapters/chat-completions/chat-completions-converter.test.ts`, `tests/unit/orchestration/agent-runtime/llm/adapters/chat-completions/openrouter-request-shape.test.ts`, and `tests/unit/orchestration/agent-runtime/llm/adapters/openai/chatgpt-backend/sse.test.ts`.
- **opencode** (MIT): the Code Mode result text in `src/orchestration/modules/code-mode/result-format.ts`, adapted from `packages/core/src/codemode/tool.ts` of opencode; the saved script variables in `src/orchestration/modules/code-mode/script/variables.ts` and the sentences on them, on background scripts and on input blocks in `src/orchestration/modules/code-mode/tool-text.ts`, adapted from `packages/core/src/codemode/repl.ts`, `zstd.bun.ts`, and `tool.ts` of opencode at commit `29036a10c1ef18dee729fa3b8f4ff54dedc5908e`; the tool signature rendering in `src/orchestration/modules/code-mode/script/tool-schema.ts`, the catalog in `src/orchestration/modules/code-mode/script/tool-catalog.ts`, and the tool path expression in `src/orchestration/agent-runtime/tools/dispatch/tool-expression.ts`, adapted from `packages/codemode/src` of opencode; the search ranking in `src/orchestration/modules/code-mode/script/tool-ranking.ts`, copied from `packages/codemode/src/codemode/tool-runtime.ts` lines 208-447 of opencode at commit `29036a10c1ef18dee729fa3b8f4ff54dedc5908e` with the edits its header states, with the source slice in `tests/unit/orchestration/modules/code-mode/script/upstream-tool-ranking.txt`, and the drift test and the search cases ported from `packages/codemode/test/codemode.test.ts` in `tests/unit/orchestration/modules/code-mode/script/tool-catalog.test.ts`; the conversion of script arguments to data in `src/orchestration/modules/code-mode/script/tool-argument.ts`, copied from `packages/codemode/src/codemode/tool-runtime.ts` lines 1035-1084 of opencode at commit `29036a10c1ef18dee729fa3b8f4ff54dedc5908e` with the edits its header states, with the source slice in `tests/unit/orchestration/modules/code-mode/script/upstream-tool-argument.txt` and the drift test `tests/unit/orchestration/modules/code-mode/script/runtime.test.ts`; the list of a failed script's calls in `src/orchestration/modules/code-mode/script/script-calls.ts`, copied from `packages/core/src/codemode/tool.ts` lines 1541-1572 and `head` of `packages/util/src/text-boundary.ts` of opencode at that commit with the edits its header states, with the source slice in `tests/unit/orchestration/modules/code-mode/script/upstream-script-calls.txt` and the drift test `tests/unit/orchestration/modules/code-mode/code.test.ts`; the input blocks of a script in `src/orchestration/modules/code-mode/script/input-blocks.ts`, with the pattern of their first line in `src/infra/substrate/output/tools/displays/code.ts`, copied from `packages/core/src/codemode/input-blocks.ts` of opencode at that commit with the edits its header states, with the source file in `tests/unit/orchestration/modules/code-mode/script/upstream-input-blocks.txt`, and the drift test and the cases ported from `packages/core/test/codemode-input-blocks.test.ts` and `packages/core/test/codemode.test.ts` in `tests/unit/orchestration/modules/code-mode/script/input-blocks.test.ts`; the layout and the parser of the file of a saved script in `src/orchestration/modules/code-mode/invocation/script-snapshot.ts`, copied from `packages/core/src/codemode/snapshot-file.ts` lines 10-27 and 145-165 of opencode at that commit with the edits its header states, with the source slices in `tests/unit/orchestration/modules/code-mode/script/upstream-snapshot-file.txt` and the drift test `tests/unit/orchestration/modules/code-mode/script-snapshot.test.ts`; the `Bun.file`, `Bun.write` and `Bun.Glob` globals in `src/orchestration/modules/code-mode/script/globals/bun-file.ts` and `src/orchestration/modules/code-mode/script/globals/bun-glob.ts` and the path module in `src/orchestration/modules/code-mode/script/globals/path.ts`, adapted from `packages/core/src/codemode/bun.ts` and `path.ts` of opencode at that commit; the checks of a script's web request in `src/orchestration/modules/code-mode/script/fetch-checks.ts`, copied from `packages/core/src/codemode/fetch.ts` lines 27-41 and 44-50 of opencode at that commit with the edits its header states, with the source slices in `tests/unit/orchestration/modules/code-mode/script/upstream-fetch.txt`, and the drift test and the signal cases ported from `packages/core/test/codemode/fetch.test.ts` in `tests/unit/orchestration/modules/code-mode/code-fetch.test.ts`; the description of `fetch` in `src/orchestration/modules/bash/fetch.ts`, adapted from `packages/core/src/codemode/tool.ts` of opencode at that commit; the answer schema of `agent()` in `src/infra/definitions/answer-schema.ts`, copied from `packages/core/src/codemode/agents.ts` lines 126-133 and 426-486 of opencode at that commit with the edits its header states, with the source slices in `tests/unit/infra/definitions/upstream-answer-schema.txt` and the drift test `tests/unit/infra/definitions/answer-schema.test.ts`; the guide text of `agent()` in `src/orchestration/modules/subagents/tool.ts`, the guide text of `llm()` in `src/orchestration/modules/code-mode/model-call.ts`, and the strict options of both in `src/orchestration/modules/code-mode/script/globals/prompt-call.ts`, adapted from the same file of opencode at that commit; the schema attempts of `llm()` and their retry text in `src/orchestration/modules/code-mode/model-call.ts`, adapted from `packages/core/src/tool/plugin/codemode-agents.ts` of opencode at that commit; the note to a subagent that a script reads its result in `src/orchestration/modules/subagents/execution/prompts.ts`, adapted from `packages/core/src/tool/plugin/codemode-agents.ts` of opencode at that commit; and the replayed-image cut and its note text in `src/orchestration/agent-runtime/llm/history/image-limit.ts`, adapted from `boundImages` and `IMAGE_REMOVED` in `packages/core/src/session/model-request.ts` of opencode, with its drift test `tests/unit/orchestration/agent-runtime/llm/history/image-limit.test.ts`.
- **pi-autoresearch** (MIT, Copyright (c) 2026 Tobi Lutke and David Cortés, https://github.com/davebcn87/pi-autoresearch): the experiment loop in `src/orchestration/modules/experiments/`, `src/tui/modules/experiments/dashboard-lines.ts`, and the dashboard confidence bands in `webview/src/modules/experiments/strip.tsx` and its test `webview/src/modules/experiments/strip.test.tsx`; the skills in `src/orchestration/modules/experiments/definitions/skills/experiment-charter/` and `src/orchestration/modules/experiments/definitions/skills/experiment-finalize/`; and their tests in `tests/unit/orchestration/modules/experiments/` and `tests/integration/orchestration/modules/experiments/`.
- **OMP / pi** (MIT): the reply wait and its cycle check in `src/orchestration/session/control/messaging/reply-waits.ts`; the session-message envelope text in `src/orchestration/agent-runtime/llm/history/provider-history.ts`; and the native search engine and glob helpers in `crates/ripgrep/src/grep.rs` and `crates/ripgrep/src/glob_util.rs`, adapted from `crates/pi-natives/src/grep.rs` and `crates/pi-natives/src/glob_util.rs` of OMP (https://github.com/can1357/oh-my-pi). Its license and copyright notice ship beside the compiled crate as `crates/ripgrep/LICENSE.omp`.
- **Codex CLI** (Apache License 2.0): the session-message envelope and the session list row in `src/orchestration/agent-runtime/llm/history/provider-history.ts` and `src/orchestration/agent-runtime/tools/sessions/list-sessions.ts`; the patch grammar in `src/orchestration/agent-runtime/tools/edit/apply-patch.ts`; the session-notes token-budget messages in `src/infra/definitions/agent-assets/session-notes.ts`, adapted from `codex-rs/models-manager/models.json` and changed by Flywheel as the replacement ledger in their test records, and that test `tests/unit/orchestration/agent-runtime/session-notes-prompts.test.ts`; the paragraph on concrete and open-ended goals in `src/orchestration/modules/persistent-mode/guidance.ts`, copied unchanged from `model_messages.persistent_instructions` of `gpt-6.3-astra` in `codex-rs/models-manager/models.json` and checked by `tests/unit/orchestration/modules/persistent-mode/guidance.test.ts`; the GPT-6 guidance passages in `src/orchestration/agent-runtime/request/prompt/model-chat-body.ts`, copied from the `instructions_template` of the `gpt-6.3-astra`, `gpt-6.2-sol`, `gpt-6.2-astra`, `gpt-6.1-sol`, `gpt-6.1-terra`, `gpt-6-sol`, `gpt-6-astra`, and `gpt-6-luna` entries of `codex-rs/models-manager/models.json` and changed by Flywheel as the replacement ledger in their drift test records, and that test `tests/unit/orchestration/agent-runtime/request/prompt/model-chat-body.test.ts`, because OpenAI asked integrators to use these passages (https://x.com/pvncher/status/2124487842852131199); the seek test cases in `tests/unit/infra/substrate/file-mutations/file-edit/seek-sequence.test.ts`; and the ChatGPT backend error-frame fixture shapes in `src/orchestration/agent-runtime/llm/adapters/openai/chatgpt-adapter/sse.ts`, `src/orchestration/agent-runtime/llm/routing/provider-availability.ts`, and `tests/unit/orchestration/agent-runtime/llm/adapters/openai/chatgpt-backend/sse.test.ts`.
- **Hermes** (MIT): the phone keyboard inset in `webview/phone/keyboard-inset.ts` and its test `webview/phone/keyboard-inset.test.ts`; the tool-name fuzzy-match cutoff in `src/orchestration/agent-runtime/tools/dispatch/tool-dispatch.ts`; and the escape-normalized tier of the string edit planner in `src/infra/substrate/file-mutations/file-edit/string-edit.ts`.
- **anti-slop** (MIT, Copyright (c) 2026 Dillon Mulroy, https://github.com/dmmulroy/anti-slop, and its fork https://github.com/K-Mistele/anti-slop under the same license): the Oxlint rule plugins in `scripts/oxlint-plugin-anti-slop/`, vendored and adapted from the fork's `src/rules/`, `src/shared/`, `src/effect/`, and `src/martinfowler/` directories at commit `b7c1619`.
- **anti-slop, K-Mistele fork** (MIT, Copyright (c) 2026 Dillon Mulroy, https://github.com/K-Mistele/anti-slop): the LLM-judged Effect and Martin Fowler rule presets, the changed-file runner, and the diff rules in `scripts/anti-slop-llm/`, vendored from its `src/jev/`, `src/martinfowler/`, and `src/diff-rules/` directories at commit `b7c1619` and changed as `scripts/anti-slop-llm/UPSTREAM.md` states.
- **oxlint-plugin-jev, K-Mistele fork** (MIT, Copyright (c) 2026 Robert Soriano, https://github.com/K-Mistele/oxlint-plugin-jev): the Oxlint plugin in `scripts/oxlint-plugin-jev/`, vendored from its `src/` directory at commit `741b19b` and changed as `scripts/oxlint-plugin-jev/UPSTREAM.md` states.
- **fff** (MIT, Copyright (c) 2025 Dmitriy Kovalenko, https://github.com/dmtrKovalenko/fff.nvim): the definition and import line classifiers in `src/orchestration/agent-runtime/tools/search/search-ranking.ts`, adapted from its `grep.rs`, and the output budget grain in `src/orchestration/agent-runtime/tools/search/search-pipeline.ts`.
- **deslop-please** (MIT, Copyright (c) 2026 Deterministic Machines, Inc., https://github.com/deterministic-machines/deslop-please): the architecture rules module-cycle, tangle, field-leak, shallow-module, wide-directory, and long-file, their graph, and their finding format in `scripts/architecture/` and `scripts/check-architecture.ts`, ported from its `src/graph/`, `src/lint/`, `src/model/`, and `src/format/` from Rust to TypeScript, with the TypeScript-specific changes that the comments of `scripts/architecture/rules.ts` state.
- **i-have-adhd** (MIT, Copyright (c) 2026 Ayoub Ghriss, https://github.com/ayghri/i-have-adhd): the numbered reply rules and their examples in the `replies` section of `src/orchestration/agent-runtime/request/prompt/model-chat-body.ts`, adapted from its `skills/i-have-adhd/SKILL.md`.
- **FreeHand** (MIT, Copyright (c) Microsoft Corporation, https://github.com/microsoft/FreeHand): the development-only minimal agent in `src/orchestration/modules/development/minimal-agent/`, a port of its headless harness at commit `06343fe`. `vendored/prompt.md` is its `src/freehand/prompt.md` byte for byte, and `vendored/bash-tool.json` is the bash tool specification of its `src/freehand/runtime/agent.py` rendered as JSON. The loop, the editable transcript, the bash runner, the status line, and the first-message context follow that `agent.py` and its `session.py`, changed by Flywheel as the replacement ledger and the deviation list in `instructions.ts` state, with the drift test `tests/unit/orchestration/modules/development/minimal-agent/instructions.test.ts`.
- **Effect** (MIT, Copyright (c) 2023 Effectful Technologies Inc., https://github.com/Effect-TS/effect-smol): the MessagePack RPC serialization in `src/protocol/rpc/rpc-msgpack.ts`, ported from `src/unstable/rpc/RpcSerialization.ts` of effect 4.0.0-beta.84 and changed only as the ledger at the top of that file states.
- **superpowers** (MIT, Copyright (c) 2025 Jesse Vincent, https://github.com/obra/superpowers): text about plans and dispatches at commit `522986dabe61efd8bee711a6ffe30df679cf6195`. From its `skills/writing-plans/SKILL.md` come the question about the five situations that a request implies in `src/agent-skills/design/SKILL.md`, and what a plan holds and how long it is in `src/agent-skills/implementation-planning/SKILL.md`. From its `skills/subagent-driven-development/SKILL.md` come the five points of a prompt in `src/orchestration/modules/subagents/execution/prompts.ts`. The source texts are in `tests/fixtures/upstream/plan-writing/excerpts.json`, and `tests/unit/workflows/plan-writing-upstream.test.ts` is the replacement ledger and the drift test.
- **Compound Engineering** (MIT, Copyright (c) 2025 Every, https://github.com/EveryInc/compound-engineering-plugin): the rule in `src/agent-skills/design/SKILL.md` that a claim about code quotes a line that the writer read, from `skills/ce-ideate/references/divergent-ideation.md` at commit `58772c33a194cf357392147c3718b82d54e2f812`, with the same source texts, replacement ledger, and drift test.
- **Claude Code Monitor guidance** (proprietary Anthropic software; copyright line preserved verbatim from the source file: (c) Anthropic PBC. All rights reserved. Use is subject to the Legal Agreements outlined here: https://code.claude.com/docs/en/legal-and-compliance): the watch field guidance in `src/orchestration/agent-runtime/tools/bash/bash-guidance.ts` and the batching sentence of WATCH_RUNNING_RULES in `src/orchestration/agent-runtime/tools/bash/execution/shell-execution.ts`, copied from the Monitor description (Xbs and c in version 2.1.322, release binary SHA-256 a9d237949db816a0b7afd88a9a8e1df36b3a597a30f5a41d1c0539eb180a3450) and changed by Flywheel only as `src/orchestration/agent-runtime/tools/bash/watch-upstream-ledger.json` records, with the drift test `tests/unit/orchestration/agent-runtime/tools/bash/watch-upstream-drift.test.ts` and behavioral assertions in `tests/unit/orchestration/agent-runtime/tools/bash/tools-bash-watch.test.ts`. These copied sentences remain Anthropic's under those terms, and the Apache License 2.0 does not relicense them.

### pstack method excerpts

Source: [pstack](https://github.com/cursor/plugins/tree/0a7e681e52d45436846fd182ca728e7d5b5f7435/pstack), revision `0a7e681e52d45436846fd182ca728e7d5b5f7435`. Replacement ledger for the excerpts from `pstack/skills/`:

- `principle-attack-the-premise/SKILL.md` to `src/agent-skills/verification/SKILL.md`: retain the trigger, the written premise, the distinguishing observation and the first sentence about contradictory evidence. Qualify "the next fix" with "that assumes it" and leave repair to the owner of the fix.
- `principle-build-the-lever/SKILL.md` to `src/agent-skills/implementation/SKILL.md`: retain the first-unit proof and safe rerun. Limit the rule to bulk equivalent changes, replace "fan-out" with "one agent per site", allow reuse before building the smallest script, and compare with the manual result. Omit mandatory files and delegation rules. Planning and implementation briefs apply this distinction before splitting work.
- `figure-it-out/SKILL.md` to `src/agent-skills/verification/SKILL.md`: retain the verdict bullet from Phase C. Map it to the brief's labels and keep missing evidence separate from repair targets.

```text
MIT License

Copyright (c) 2026 Lauren Tan

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Terminal system theme

The terminal system-theme math and solver are adapted from pi at revision `ea448f454af474f3e2fe9733b331e17b0662f5d6`, https://github.com/earendil-works/pi/tree/ea448f454af474f3e2fe9733b331e17b0662f5d6. Copyright (c) 2025 Mario Zechner, MIT License. The MIT License text appears above. The Oklab and OKHSL conversion also preserves Copyright (c) 2021 Björn Ottosson and his MIT notice in `src/protocol/settings/oklab.ts`.

| Original source | Flywheel destination | Adaptation and replacement ledger |
|---|---|---|
| `packages/tui/src/oklab.ts` | `src/protocol/settings/oklab.ts` | Copied first. Replaced the terminal-color type import with canonical RGB channels. Replaced array-to-tuple assertions and unchecked indexing with fixed tuples for strict TypeScript. Preserved conversion coefficients, gamut equations, and the Ottosson notice. |
| `packages/tui/src/colors.ts` | `src/protocol/settings/oklch.ts` | Retained only hue-preserving OKLCH gamut mapping and RGB-to-OKLCH conversion. Replaced the renderer color union with RGB and OKLCH channel objects. Omitted parsing, indexed colors, mixing, ANSI emission, and style helpers. |
| `packages/coding-agent/src/modes/interactive/theme/system-theme.ts` | `src/tui/context/theme/system-theme.ts` | Copied first. Replaced the role and surface recipe with all Flywheel `TuiTheme` fields. Retained the used target-lightness curves, family coefficients, Gaussian falloff, source chroma cap, dependency ordering, appearance detection, and minimal relaxation search. Removed unused families, levels, role recipes, and saturation controls. Replaced the unreported-color ANSI tier with the existing Flywheel named fallback. Published explicit OpenTUI RGBA colors instead of default-color sentinels. Removed the upstream foreground-emphasis-selection policy: preserve a reported foreground that already meets 4.5:1 on all required surfaces. Applied the nominal 4.5:1 correction to all generated text roles. Kept the source hue and chroma cap through curve painting, WCAG correction, and secondary hierarchy correction. Bounded neutral lower-tier contrast by the corrected body, using the least readable valid neutral endpoint and bounded lightness bisection. Mapped Flywheel textSubtle to the perceptual lightness midpoint between corrected body and muted text, not upstream's lower subtle tier. Solarized RGB quantization makes the least valid neutral endpoint slightly stronger than the initially corrected body (dark 5.640476 versus 5.611172; light 5.298636 versus 5.247675 on ground). An already-unreadable foreground receives only the minimum additional correction needed to accommodate that endpoint; all shared foreground roles use the corrected body. An already-readable reported foreground remains unchanged. Used a readable ground-pole endpoint for panel bisection because a palette hue at the background's OKLab lightness can fall below the WCAG floor on mid-gray grounds. Resolved selection foreground separately as black or white. Removed the duplicate palette length check: the terminal hook supplies the canonical full 16-slot palette. |

The Flywheel adaptation shares its contrast floor and bisection primitive with named themes. A shared final readable-palette pass preserves valid generated colors and corrects text on its rendered fills. Body roles target 1.15 times semantic muted contrast on interface fills. A readable terminal-reported foreground takes priority over this preferred gap, but not the contrast floor. Shared body roles receive the same hierarchy policy. Subdued palettes use opaque lightness corrections instead of foreground alpha. The normal palette supplies subdued hue anchors to avoid repeated byte-rounding drift. The independent write syntax palette is unchanged.

Without a reported background, the fallback uses the existing Flywheel dark preset or GitHub light preset according to the appearance hint. The light preset keeps independent syntax colors on a light rendered ground.

## Vendored components

- **ripgrep** (compiled into `crates/ripgrep/*.node`), dual-licensed MIT or Unlicense; used here under the MIT License. Copyright (c) Andrew Gallant. https://github.com/BurntSushi/ripgrep
- **PCRE2 10.46** (statically compiled into `crates/ripgrep/*.node` through `pcre2-sys`), BSD-3-Clause WITH PCRE2-exception. Copyright (c) 1997-2007 University of Cambridge, Copyright (c) 2007-2024 Philip Hazel, Copyright (c) 2009-2024 Zoltan Herczeg, and other contributors. The complete PCRE2 license text is preserved below and in both `crates/ripgrep/THIRD-PARTY-LICENSES.txt` and `THIRD-PARTY-LICENSES.txt`. https://github.com/PCRE2Project/pcre2/tree/pcre2-10.46
- **Monaspace Argon** font (`assets/fonts/monaspace-argon/`, and the website copy `website/public/fonts/monaspace-argon.woff2` and `website/public/fonts/monaspace-argon-bold.woff2`), SIL Open Font License 1.1; the full license ships alongside the font as `OFL.txt`, and beside the website copy as `website/public/fonts/OFL-monaspace-argon.txt`. Copyright (c) 2023 GitHub. https://github.com/githubnext/monaspace
- **Fraunces** font (`website/public/fonts/fraunces-soft-latin.woff2`), SIL Open Font License 1.1; the full license ships alongside the font as `website/public/fonts/OFL-fraunces.txt`. Copyright 2018 The Fraunces Project Authors. https://github.com/undercasetype/Fraunces
- **Wix Madefor Text** font (`website/public/fonts/wix-madefor-text-*.woff2`), SIL Open Font License 1.1; the full license ships alongside the font as `website/public/fonts/OFL-wix-madefor-text.txt`. Copyright 2021 The Wix Madefor Project Authors. https://github.com/wix/wixmadefor
- **Lobe Icons** (the Fireworks mark in `website/src/pages/index.astro`, from `icons/fireworks.svg` of `@lobehub/icons-static-svg` 1.107.0), MIT License, Copyright (c) 2023 LobeHub. The license text appears above. The mark is a trademark of Fireworks AI. https://github.com/lobehub/lobe-icons
- **OpenCode TUI color themes** (`src/protocol/settings/themes/*.json`), MIT License, Copyright (c) 2025 opencode. The license text appears above. https://github.com/anomalyco/opencode
- **Zig 0.15.2 compiler-rt and mingw-w64 runtime** (statically linked into `crates/windows-launcher/*.exe` and `crates/windows-git-forwarder/*.exe` by `zig cc` for the `x86_64-windows-gnu` and `aarch64-windows-gnu` targets). Zig links its own compiler-rt, MIT License, Copyright (c) Zig contributors, and the mingw-w64 startup and stdio objects that it ships in `lib/libc/mingw/`. Most of those objects are in the public domain; the others are under the Zope Public License 2.1, Copyright (c) 2009 - 2013 by the mingw-w64 project. The C runtime itself is the Windows Universal C Runtime, which the executables load from the system. Both license texts are in `THIRD-PARTY-LICENSES.txt`. https://github.com/ziglang/zig/tree/0.15.2
- **models.dev catalog** (`src/infra/providers/llm/models/models-bundled.txt`, a snapshot that `scripts/refresh-models-snapshot.ts` fetches from https://models.dev), MIT License, Copyright (c) 2025 models.dev. The license text appears above, and the upstream file is kept in `third-party/reviewed/data/models.dev/LICENSE`, which `THIRD-PARTY-LICENSES.txt` reproduces. https://github.com/anomalyco/models.dev
- **Flywheel tokenizer** (`crates/tokenizer/`), with source and data adapted from OMP, ctok, OpenAI tiktoken, and xutf, plus the statically linked Rust standard library. The pinned revisions, vocabulary origins, narrow adaptations, fixture interpretation, toolchain, copyright notices, and complete license texts are preserved in `crates/tokenizer/NOTICE.md` and its referenced license files. The crate declares `license = "MIT"` in its `Cargo.toml` on purpose, because most of its source is adapted MIT code; the rest of Flywheel is licensed under Apache-2.0.

## Bundled dependencies

Every distributed artifact carries the applicable material from `THIRD-PARTY-LICENSES.txt`. The generated bundle is derived from the production dependency graph in `bun.lock` and the committed native-crate ledgers.

The native archives include two Vercel Labs tools under the Apache License 2.0:

- [agent-desktop 1.4.1](https://github.com/vercel-labs/agent-desktop/tree/e00ed7ab4b53e5dbbe2a01600783b33ca97fbd29), including its embedded guides, macOS helper and Linux clipboard helper. Flywheel uses the release binaries on macOS and Windows. On Linux, Flywheel builds the same source without changes and links musl statically.
- [agent-browser 0.45.0](https://github.com/vercel-labs/agent-browser/tree/f0a98351ec920bd826b22c98dacf8414f04b9832), Copyright 2025 Vercel Inc. Flywheel distributes the release CLI, the `skill-data` guides from [the matching npm package](https://registry.npmjs.org/agent-browser/-/agent-browser-0.45.0.tgz), and the adapted discovery guide described above. The CLI embeds the dashboard, the Geist font, React DevTools code, Chrome DevTools Protocol bindings and axe-core. For its JPEG support, this software is based in part on the work of the Independent JPEG Group.

The source of [axe-core 4.12.1](https://github.com/dequelabs/axe-core/tree/5d002cca1f862a0699d9f1bb7b5a1ec334fa1b22) and the [Public Suffix List data compiled into psl 2.1.246](https://github.com/addr-rs/psl/blob/2208c555688d015e502c86c872975ecff379c403/src/list.rs) is available under the Mozilla Public License 2.0. The bundle includes the license and the notices for dependencies of axe-core. The dashboard uses DOMPurify under its Apache License 2.0 option.

The reviews under `third-party/reviewed/runtime/` retain each release's `LICENSE`, `Cargo.lock`, dependency ledger and Rust standard library notices. Each ledger covers the complete lockfile, including build and target dependencies that some binaries omit. The legal texts come from the checksum-verified crates, their recorded source revisions or the manifest declarations and standard terms identified in the ledger. The dashboard ledger uses the release's `pnpm-lock.yaml` and the corresponding npm packages. Identical texts have a reference to their first occurrence. Rust 1.89.0 and 1.100.0 use the same MIT and Apache texts as the tokenizer. The Linux desktop and musl browser builds link musl 1.2.3 and 1.2.5 respectively, whose copyright files are identical. The Windows browser build also uses the mingw-w64 runtime covered in the bundle.

The `flywheel` binary embeds the **Bun 1.4.4** runtime, because `bun build --compile` builds it. Bun is MIT-licensed. Bun statically links JavaScriptCore and WebKit, which are LGPL-2, and tinycc, which is LGPL-2.1. It also statically links other libraries under permissive licenses, which Bun's license file lists. The source of JavaScriptCore and WebKit that Bun 1.4.4 uses is at https://github.com/oven-sh/WebKit/tree/d6375c72affe0f70222cdcb45012b10f0bf3a9d5. The tinycc source is at https://github.com/oven-sh/tinycc/tree/05f0fafaa3be31e31d7b4b5c17dc60f62c991171. The Bun source and its relink instructions are at https://github.com/oven-sh/bun/tree/bun-v1.4.4. Bun's license file and the LGPL-2 and LGPL-2.1 texts are in `THIRD-PARTY-LICENSES.txt`. The bundle also has one section for each other component that Bun's license file names: the statically linked libraries, the code that `bun check`, `bun lint`, and `bun fmt` port from other projects, and the embedded polyfills. These sections carry the license and notice texts that `scripts/review-bun-runtime-licenses.ts` fetched from each upstream repository at a pinned commit, or from the published package of the one component whose repository no longer exists, and that `third-party/reviewed/runtime/bun-1.4.4/components/` keeps. Where Bun names the version that it links, the pin is that version. Bun names no version for the code that it ports, so the pin of such a component is the upstream commit that the review read. For libarchive, whose license file defers to the notice in each source file, the section also carries the distinct notices of the source files that Bun compiles.

Flywheel distributes libvips 8.18.8 and its dependency set as separately replaceable shared libraries through sharp-libvips 1.3.5. The complete component license table, GNU GPL 3.0 and LGPL 3.0 terms, and exact source provenance at https://github.com/lovell/sharp-libvips/tree/v1.3.5 accompany the binaries in `THIRD-PARTY-LICENSES.txt`.

Flywheel distributes FFmpeg 9.0.2 under LGPL-2.1-or-later, statically linked by OpenTUI 0.9.13 into the separately replaceable libopentui shared library. The LGPL-2.1 text, the FFmpeg and zlib source notice, and exact source provenance at https://ffmpeg.org/releases/ffmpeg-9.0.2.tar.xz and https://github.com/anomalyco/opentui/tree/v0.9.13 accompany the binaries in `THIRD-PARTY-LICENSES.txt`.

Each release archive also includes the unmodified Claude engine binary from `@anthropic-ai/claude-agent-sdk` 0.3.358, the version that `package.json` pins. `scripts/claude-engine-asset.ts` copies it from the locked platform package and checks it against the `bun.lock` integrity and the SHA-256 that the SDK manifest states. This binary is proprietary Anthropic software, and the Apache License 2.0 does not cover it. Its terms are in the SDK's `LICENSE.md`, which `THIRD-PARTY-LICENSES.txt` reproduces.

Each release archive also includes the unmodified Antigravity CLI (`agy`) of Google LLC, in the release that `scripts/antigravity-engine-pin.json` pins. The Antigravity CLI section of `THIRD-PARTY-LICENSES.txt` names that version. `scripts/antigravity-engine-asset.ts` downloads Google's published artifact for each platform and checks it against the SHA-512 digest that Google's release manifest states and the size and SHA-256 that the pin records. This binary is Google software, and the Apache License 2.0 does not cover it. The Google Antigravity Additional Terms of Service (https://antigravity.google/terms) and the Google Terms of Service (https://policies.google.com/terms) govern its use, as `THIRD-PARTY-LICENSES.txt` states.

## Benchmark material

Some benchmark tasks copy material from external datasets and projects, and the table below names their task folders. This material keeps its upstream licenses, and Flywheel's repository license does not relicense it. The DS-1000 data stays under its CC BY-SA license. Each task folder holds its provenance record, its copy ledger, and the full license and notice texts, so this file does not repeat them. The task folders also keep the notices of the runtimes, Python wheels, and bundled libraries that the tasks use, such as Python, Node.js, and the libraries that Redis bundles. The other tasks and fixtures under `bench/` are Flywheel's own material.

| Upstream | Source | License | Provenance and license texts |
|---|---|---|---|
| DS-1000 | https://github.com/xlang-ai/DS-1000 | CC BY-SA 4.0. The source Stack Overflow question and answer revisions are under CC BY-SA 3.0 and 4.0. | `bench/tasks/implement/ds1000-298/` |
| SWE-bench Verified dataset | https://huggingface.co/datasets/princeton-nlp/SWE-bench_Verified | MIT, as the publisher labels it. The label does not relicense the source code, issue text, or patches in it. | `bench/tasks/implement/astropy__astropy-14598/`, `bench/tasks/implement/psf__requests-6028/` |
| SWE-bench Multilingual dataset | https://huggingface.co/datasets/SWE-bench/SWE-bench_Multilingual | MIT, as its dataset card declares | `bench/tasks/implement/redis__redis-10068/` |
| SWE-bench harness | https://github.com/SWE-bench/SWE-bench | MIT | `bench/tasks/implement/astropy__astropy-14598/`, `bench/tasks/implement/psf__requests-6028/`, `bench/tasks/implement/redis__redis-10068/` |
| SWE-Gym dataset and its SWE-Bench fork | https://huggingface.co/datasets/SWE-Gym/SWE-Gym, https://github.com/SWE-Gym/SWE-Bench-Fork | Dataset: MIT, as its dataset card declares. Grader: MIT (SWE-bench), with the SWE-Gym Apache-2.0 notice kept. | `bench/tasks/implement/getmoto__moto-7365/` |
| astropy | https://github.com/astropy/astropy | BSD-3-Clause | `bench/tasks/implement/astropy__astropy-14598/` |
| moto | https://github.com/getmoto/moto | Apache-2.0 | `bench/tasks/implement/getmoto__moto-7365/` |
| Requests | https://github.com/psf/requests | Apache-2.0 | `bench/tasks/implement/psf__requests-6028/` |
| Redis | https://github.com/redis/redis | BSD-3-Clause | `bench/tasks/implement/redis__redis-10068/` |
| Deep SWE (Datacurve) | https://github.com/datacurve-ai/deep-swe | Apache-2.0, for Datacurve's own contributions only | `bench/tasks/implement/httpx-streaming-json-iteration/` |
| HTTPX | https://github.com/encode/httpx | BSD-3-Clause | `bench/tasks/implement/httpx-streaming-json-iteration/` |
| SWE-bench Pro (Scale AI) | https://github.com/scaleapi/SWE-bench_Pro-os | MIT | `bench/tasks/implement/ansible__ansible-40ade1f8/`, `bench/tasks/implement/navidrome__navidrome-69e0a266/` |
| Navidrome | https://github.com/navidrome/navidrome | GPL-3.0 | `bench/tasks/implement/navidrome__navidrome-69e0a266/` |
| Ansible | https://github.com/ansible/ansible | GPL-3.0 | `bench/tasks/implement/ansible__ansible-40ade1f8/` |
| SWE-gen-JS | https://github.com/abundant-ai/SWE-gen-JS | Apache-2.0 | `bench/tasks/implement/jquense__yup-2305/` |
| yup | https://github.com/jquense/yup | MIT | `bench/tasks/implement/jquense__yup-2305/` |
| Terminal-Bench 2.1 | https://github.com/harbor-framework/terminal-bench-2-1 | Apache-2.0 | `bench/tasks/implement/regex-chess/`, `bench/tasks/implement/scheme-metacircular/` |
| Exercism Rust track and problem specifications, through the Aider polyglot benchmark | https://github.com/exercism/rust, https://github.com/exercism/problem-specifications, https://github.com/Aider-AI/polyglot-benchmark | MIT | `bench/tasks/implement/rust-react/` |
| Aider | https://github.com/Aider-AI/aider | Apache-2.0, for the original instruction addendum | `bench/tasks/implement/rust-react/` |

## PCRE2 license

Source: https://github.com/PCRE2Project/pcre2/blob/pcre2-10.46/LICENCE.md

```text
PCRE2 License
=============

| SPDX-License-Identifier: | BSD-3-Clause WITH PCRE2-exception |
|---------|-------|

PCRE2 is a library of functions to support regular expressions whose syntax
and semantics are as close as possible to those of the Perl 5 language.

Releases 10.00 and above of PCRE2 are distributed under the terms of the "BSD"
licence, as specified below, with one exemption for certain binary
redistributions. The documentation for PCRE2, supplied in the "doc" directory,
is distributed under the same terms as the software itself. The data in the
testdata directory is not copyrighted and is in the public domain.

The basic library functions are written in C and are freestanding. Also
included in the distribution is a just-in-time compiler that can be used to
optimize pattern matching. This is an optional feature that can be omitted when
the library is built.


COPYRIGHT
---------

### The basic library functions

    Written by:       Philip Hazel
    Email local part: Philip.Hazel
    Email domain:     gmail.com

    Retired from University of Cambridge Computing Service,
    Cambridge, England.

    Copyright (c) 1997-2007 University of Cambridge
    Copyright (c) 2007-2024 Philip Hazel
    All rights reserved.

### PCRE2 Just-In-Time compilation support

    Written by:       Zoltan Herczeg
    Email local part: hzmester
    Email domain:     freemail.hu

    Copyright (c) 2010-2024 Zoltan Herczeg
    All rights reserved.

### Stack-less Just-In-Time compiler

    Written by:       Zoltan Herczeg
    Email local part: hzmester
    Email domain:     freemail.hu

    Copyright (c) 2009-2024 Zoltan Herczeg
    All rights reserved.

### All other contributions

Many other contributors have participated in the authorship of PCRE2. As PCRE2
has never required a Contributor Licensing Agreement, or other copyright
assignment agreement, all contributions have copyright retained by each
original contributor or their employer.


THE "BSD" LICENCE
-----------------

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are met:

* Redistributions of source code must retain the above copyright notices,
  this list of conditions and the following disclaimer.

* Redistributions in binary form must reproduce the above copyright
  notices, this list of conditions and the following disclaimer in the
  documentation and/or other materials provided with the distribution.

* Neither the name of the University of Cambridge nor the names of any
  contributors may be used to endorse or promote products derived from this
  software without specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS"
AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE
IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE
ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT OWNER OR CONTRIBUTORS BE
LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR
CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF
SUBSTITUTE GOODS OR SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS
INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN
CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE)
ARISING IN ANY WAY OUT OF THE USE OF THIS SOFTWARE, EVEN IF ADVISED OF THE
POSSIBILITY OF SUCH DAMAGE.


EXEMPTION FOR BINARY LIBRARY-LIKE PACKAGES
------------------------------------------

The second condition in the BSD licence (covering binary redistributions) does
not apply all the way down a chain of software. If binary package A includes
PCRE2, it must respect the condition, but if package B is software that
includes package A, the condition is not imposed on package B unless it uses
PCRE2 independently.

End
```
