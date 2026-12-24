import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { temporaryDirectories } from "../../helpers/directories.js";
import { dirname, join, resolve } from "node:path";
import { CAPABILITY_PHRASES, findCapabilityTableDrift, findCapabilityTermViolations, realCapabilityVocabulary } from "../../../scripts/capability-terms.js";
import { DEVELOPMENT_MODULES } from "../../../src/orchestration/development-modules.js";
import { SHIPPED_MODULES } from "../../../scripts/shipped-modules.js";

const REPO_ROOT = resolve(import.meta.dir, "../../..");
// One vocabulary of the real catalog for every case: building it reads every bundled definition once.
const vocabulary = await realCapabilityVocabulary(REPO_ROOT, [...SHIPPED_MODULES, ...DEVELOPMENT_MODULES]);

const temporaryDirectory = temporaryDirectories();

/** The findings of the rule over a tree that holds only `files`, at their repository paths. */
async function findings(files: { readonly [path: string]: string }): Promise<string[]> {
  const root = temporaryDirectory("flywheel-capability-terms-test-");
  for (const [relPath, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, relPath)), { recursive: true });
    writeFileSync(join(root, relPath), content);
  }
  return (await findCapabilityTermViolations(root, vocabulary)).map((finding) => `${finding.path}:${finding.line} ${finding.module}`);
}

// Each mutation restores a reference that the prompt inventory found and an earlier unit removed; its corrected form
// is the shape the owner now has.
const MUTATIONS = [
  {
    name: "process wait guidance that names workflows",
    path: "src/orchestration/agent-runtime/tools/sessions/process.ts",
    line: 1,
    bad: 'export const WAIT = "Wait for every managed process, especially subagents and workflows.";\n',
    corrected: 'export const wait = (has: (term: string) => boolean) => has("workflow") ? "Wait for every managed process, especially subagents and workflows." : "Wait for every managed process.";\n',
    module: "workflows",
  },
  {
    name: "orchestration guidance that routes a choice to ask_user",
    path: "src/orchestration/modules/workflows/orchestration.ts",
    line: 1,
    bad: 'export const CHOICE = "When a choice needs the person, ask with `ask_user` before you continue.";\n',
    corrected: 'export const choice = (has: (term: string) => boolean) => has("ask_user") ? "When a choice needs the person, ask with `ask_user` before you continue." : "When a choice needs the person, ask in your reply before you continue.";\n',
    module: "ask-user",
  },
  {
    name: "a truncation hint that names the search tool",
    path: "src/orchestration/agent-runtime/tools/results/truncation.ts",
    line: 1,
    bad: `export const HINT = \`Output truncated. Use the search tool on \${'file'} to find the part you need.\`;\n`,
    corrected: `export const CORRECTED = \`Output truncated. Find the part you need in \${'file'}.\`;\n`,
    module: "discovery",
  },
  {
    name: "the design skill's ask_user route",
    path: "src/agent-skills/design/SKILL.md",
    line: 3,
    bad: "# Design\n\nWhen the person must decide, ask with `ask_user` and wait for the answer.\n",
    corrected: "# Design\n\n{{if:ask_user}}\nWhen the person must decide, ask with `ask_user` and wait for the answer.\n{{else}}\nWhen the person must decide, ask in your reply and wait for the answer.\n{{end}}\n",
    module: "ask-user",
  },
  {
    name: "sizing guidance that names a reviewer",
    path: "src/orchestration/agent-runtime/request/prompt/system-prompt.ts",
    line: 1,
    bad: 'export const SIZE = "Every expensive move, such as adding a reviewer, must pass a size test.";\n',
    corrected: 'export const size = (has: (term: string) => boolean) => has("type:reviewer") ? "Every expensive move, such as adding a reviewer, must pass a size test." : "Every expensive move must pass a size test.";\n',
    module: "type:reviewer",
  },
  {
    name: "the design skill's Advisor review option",
    path: "src/agent-skills/design/SKILL.md",
    line: 4,
    bad: "# Design\n\n{{if:subagent}}\nAlso offer `Advisor review first`.\n{{end}}\n",
    corrected: "# Design\n\n{{if:subagent&type:advisor}}\nAlso offer `Advisor review first`.\n{{end}}\n",
    module: "type:advisor",
  },
  {
    name: "a skill reference that names one reviewer persona",
    path: "src/orchestration/modules/workflows/definitions/skills/workflow-authoring/references/review-briefs.md",
    line: 4,
    bad: "# Review Briefs\n\n{{if:type:reviewer}}\nUse `reviewer-code-security` for a trust boundary.\n{{end}}\n",
    corrected: "# Review Briefs\n\n{{if:type:reviewer-security}}\nUse `reviewer-code-security` for a trust boundary.\n{{end}}\n",
    module: "type:reviewer-security",
  },
  {
    name: "a bundled skill script that names a reviewer",
    path: "src/orchestration/modules/workflows/definitions/skills/workflow-authoring/scripts/check.sh",
    line: 2,
    bad: "#!/bin/sh\n# Ask a reviewer to read the result.\n",
    corrected: "#!/bin/sh\n{{if:type:reviewer}}\n# Ask a reviewer to read the result.\n{{end}}\n",
    module: "type:reviewer",
  },
  {
    name: "research guidance that sends explorers",
    path: "src/agent-skills/research/SKILL.md",
    line: 4,
    bad: "# Research\n\n{{if:subagent}}\nSend one explorer for each facet.\n{{end}}\n",
    corrected: "# Research\n\n{{if:subagent&type:explorer}}\nSend one explorer for each facet.\n{{end}}\n",
    module: "type:explorer",
  },
  {
    name: "sizing guidance that dispatches implementers",
    path: "src/agent-skills/implementation/SKILL.md",
    line: 4,
    bad: "# Implementation\n\n{{if:subagent}}\nSend separable units to implementers.\n{{end}}\n",
    corrected: "# Implementation\n\n{{if:subagent&type:implementer}}\nSend separable units to implementers.\n{{end}}\n",
    module: "type:implementer",
  },
  {
    name: "roster text that routes work to the general agent",
    path: "src/orchestration/modules/subagents/execution/prompts.ts",
    line: 1,
    bad: 'export const ROUTE = "For open-ended work, dispatch general instead.";\n',
    corrected: 'export const route = (has: (term: string) => boolean) => has("type:general") ? "For open-ended work, dispatch general instead." : "";\n',
    module: "type:general",
  },
  {
    name: "review guidance that forbids a forked dispatch",
    path: "src/agent-skills/references/reviewer-protocol.md",
    line: 3,
    bad: "# Reviewer Protocol\n\nUse self-contained prompts and never `fork: true`.\n",
    corrected: "# Reviewer Protocol\n\n{{if:type:general}}\nUse self-contained prompts and never `fork: true`.\n{{else}}\nUse self-contained prompts.\n{{end}}\n",
    module: "type:general",
  },
  {
    name: "publication guidance that dispatches Ship",
    path: "src/orchestration/modules/bash/definitions/skills/worktree-lifecycle/SKILL.md",
    line: 3,
    bad: "# Worktree Lifecycle\n\nWhen publication is required, dispatch `ship` once in the worktree.\n",
    corrected: "# Worktree Lifecycle\n\n{{if:type:ship}}\nWhen publication is required, dispatch `ship` once in the worktree.\n{{else}}\nWhen publication is required, commit and push the files yourself.\n{{end}}\n",
    module: "type:ship",
  },
] as const;

describe("capability-term rule", () => {
  test("distinguishes agent dispatches from ordinary uses of general, ship and fork", async () => {
    const path = "src/agent-skills/design/SKILL.md";
    const text = [
      'Dispatch "general" with the brief.',
      "Use the `general` type for open work.",
      'Dispatch "ship" once.',
      "Then the `ship` type publishes.",
      "Ship returns publication evidence.",
      "Send a self-contained prompt and never fork your conversation into a child.",
      "In general, ship the smallest change, and keep the general rule in view.",
      "The relationship holds before you ship it. Ship the tested change. Ship it.",
      "Fork the repository before editing.",
    ];
    expect(await findings({ [path]: `${text.join("\n")}\n` })).toEqual([
      `${path}:1 type:general`, `${path}:2 type:general`, `${path}:3 type:ship`, `${path}:4 type:ship`, `${path}:5 type:ship`, `${path}:6 type:general`,
    ]);
  });

  for (const mutation of MUTATIONS) {
    test(`flags ${mutation.name} and passes its corrected form`, async () => {
      expect(await findings({ [mutation.path]: mutation.bad + mutation.corrected })).toEqual([`${mutation.path}:${mutation.line} ${mutation.module}`]);
    });
  }

  // Each guard below renders its text where the capability it names may be off; the rule passes a mention only
  // where its guard proves the capability on.
  const TOOL_TEXT = "src/orchestration/agent-runtime/tools/guidance.ts";
  test("flags guidance in unguarded branches, sibling arguments and unrelated refusals", async () => {
    const source = [
      'export const a = (has: (t: string) => boolean) => has("bash") ? "Run it." : "Run it with the bash tool.";',
      'export function b(has: (t: string) => boolean) {',
      '  if (has("bash")) return "Run it.";',
      '  return "Run it with the bash tool.";',
      '}',
      'export const c = (set: (k: string, v: string) => void) => set("bash", "Run it with the bash tool.");',
      'export function d(has: (t: string) => boolean) {',
      '  if (!has("read")) return { error: "Reading is off. Use the bash tool instead." };',
      '  return { content: "ok" };',
      '}',
    ];
    expect(await findings({ [TOOL_TEXT]: source.join("\n") })).toEqual([
      `${TOOL_TEXT}:1 bash`, `${TOOL_TEXT}:4 bash`, `${TOOL_TEXT}:6 bash`, `${TOOL_TEXT}:8 bash`,
    ]);
  });

  test("passes a mention where its guard proves the capability on, and a refusal that names the capability its guard found off", async () => {
    expect(await findings({
      [TOOL_TEXT]: [
        'export const a = (has: (t: string) => boolean) => has("bash") ? "Run it with the bash tool." : "Run it.";',
        'export function b(has: (t: string) => boolean) {\n  if (!has("bash")) return "Run it.";\n  return "Run it with the bash tool.";\n}',
        'export function c(has: (t: string) => boolean) {\n  if (!has("bash")) return { error: "The bash tool is off." };\n  return { content: "ok" };\n}',
        'export const d = (has: (t: string) => boolean) => has("bash") && has("read") ? "Use the bash tool and the read tool." : "Work in the reply.";',
      ].join("\n"),
    })).toEqual([]);
  });

  test("neither a negation, an alternative nor an else branch guarantees a capability", async () => {
    const path = "src/agent-skills/design/SKILL.md";
    const source = [
      "{{if:subagent&!type:reviewer}}",
      "Ask a reviewer.",
      "{{end}}",
      "{{if:ask_user|bash}}",
      "Ask with `ask_user`.",
      "{{end}}",
      "{{if:ask_user}}",
      "Ask with `ask_user`.",
      "{{else}}",
      "Ask with `ask_user`.",
      "{{end}}",
    ];
    expect(await findings({ [path]: source.join("\n") })).toEqual([`${path}:2 type:reviewer`, `${path}:5 ask-user`, `${path}:10 ask-user`]);
  });

  test("matches a tool name in a code span, and passes a span that its syntax names as grammar", async () => {
    const path = "src/agent-skills/design/SKILL.md";
    expect(await findings({ [path]: "Open it with `read`.\nSet the `write` key, use one of `subagent` or `headless`, and run the `code` command.\n\n| Type | Keys |\n|---|---|\n| `list` | `of` |\n" })).toEqual([`${path}:1 file-tools`]);
  });

  test("passes the capability in its own module's home, and in a thrown refusal whose guard found it off", async () => {
    expect(await findings({
      "src/orchestration/modules/workflows/launch.ts": 'export const TEXT = "Write a workflow file, then launch a workflow with it.";\n',
      "src/orchestration/agent-runtime/tools/refusal.ts": 'export function refuse(has: (t: string) => boolean): void { if (!has("workflow")) throw new Error("No workflow file can launch here."); }\n',
    })).toEqual([]);
  });

  test("finds no drift in the real table, and reports a missing entry, an unknown key, a missing source, and a scanned folder that moved", () => {
    expect(findCapabilityTableDrift(REPO_ROOT, CAPABILITY_PHRASES, vocabulary.modules)).toEqual([]);
    expect(findCapabilityTableDrift(REPO_ROOT, { gizmo: { phrases: [], sources: ["src/missing.ts"] } }, [{ id: "widget", tools: ["widget_tool"] }, { id: "gizmo", tools: [] }])).toEqual([
      'capability phrase table has no entry for module "widget", which contributes tools',
      'capability phrase table lists src/missing.ts as text of "gizmo", and it does not exist',
    ]);
    expect(findCapabilityTableDrift(REPO_ROOT, { gizmo: { phrases: [] } }, [])).toEqual(['capability phrase table names "gizmo", which is not an installed module']);
    // A folder that moved reads nothing, so the rule would pass on text that nobody checks.
    const moved = temporaryDirectory("flywheel-capability-roots-");
    for (const kept of ["src/agent-skills", "src/workflows", "src/orchestration/modules"]) mkdirSync(join(moved, kept), { recursive: true });
    expect(findCapabilityTableDrift(moved, {}, [])).toEqual([
      "capability-term lint scans src/infra/definitions/agent-assets, and it does not exist",
      "capability-term lint scans src/orchestration/agent-runtime, and it does not exist",
      "capability-term lint scans src/workflows/agents, and it does not exist",
      "capability-term lint scans src/workflows/agents/personas, and it does not exist",
      "capability-term lint scans src/workflows/output-contract, and it does not exist",
      "capability-term lint scans src/workflows/skills, and it does not exist",
    ]);
    expect(findCapabilityTableDrift(REPO_ROOT, { gizmo: { phrases: [], harnesses: ["src/orchestration/modules/development/benchmark"] } }, [{ id: "gizmo", tools: [] }])).toEqual([
      'capability phrase table lists src/orchestration/modules/development/benchmark as a harness of "gizmo", and it is not a directory in that module\'s home',
    ]);
  });
});
