import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadEngineeringDoctrine } from "../../../../../../src/infra/definitions/agent-assets/system-prompt.js";
import { buildSystemPrompt, buildSystemPromptParts } from "../../../../../../src/orchestration/agent-runtime/request/prompt/system-prompt.js";
import { renderSystemPrompt } from "../../../../../../src/orchestration/agent-runtime/llm/system-prompt-tiers.js";
import type { AgentPurpose } from "../../../../../../src/orchestration/agent-runtime/types.js";
import { testDirectories } from "../../../../../helpers/directories.js";
import { promptCapabilities, promptOptions } from "../../../../../helpers/prompt-capabilities.js";

const promptRealmPath = mkdtempSync(join(tmpdir(), "commit-publication-prompt-"));
const engineeringDoctrine = loadEngineeringDoctrine(testDirectories(promptRealmPath));
const COMMIT_MARKERS = [
  "A repository-changing unit is complete only when relevant verification passes and the unit is committed and pushed.",
  "Publish each unit before starting another unit or reporting completion.",
  "publish with `commit + push` without asking for a publication-mode decision",
  "Run the repository's standard gates first.",
  "A gate that also fails at the destination's tip without your change is not a blocker: prove that",
  "run the narrowest relevant tests and lint or type checks for the unit's changed files, then publish the unit.",
] as const;
const COMMIT_MESSAGE_RULES = [
  "One commit per unit: the unit's supporting refactors and tests ride in its commit",
  "Every commit message follows the repository's commit convention.",
] as const;

afterAll(() => rmSync(promptRealmPath, { recursive: true, force: true }));

describe("commit publication prompt contract", () => {
  it("gives an agent with a shell the publication procedure", () => {
    const prompt = renderSystemPrompt(buildSystemPrompt(promptOptions({
      corePrompt: "core", engineeringDoctrine, promptKind: "subagent",
      tools: [{ name: "bash", action: "ui_meta", description: "bash" }],
    })));
    expect(prompt).toContain("COMMITS:");
    for (const marker of COMMIT_MARKERS) expect(prompt).toContain(marker);
  });

  it("leaves publication to the chat in the prompt that every agent it started shares", () => {
    const launched: readonly AgentPurpose[] = [
      { kind: "subagent", renderAs: "subagent", parentToolUseId: "call-1" },
      { kind: "subagent", renderAs: "chat", parentToolUseId: "call-2" },
      { kind: "workflow-agent", briefScope: { briefId: "implement" }, workflowAttemptId: "implement:attempt:1" },
      { kind: "workflow-follow-up" },
      // A persona benchmark measures the prompt that a subagent reads.
      { kind: "persona-benchmark" },
    ];
    const has = promptCapabilities([{ name: "bash" }]);
    const doctrine = (options: { readonly purpose?: AgentPurpose }) => buildSystemPromptParts(promptOptions({
      corePrompt: "core", engineeringDoctrine, promptKind: "chat", tools: [], capabilities: has, ...options,
    })).find((part) => part.label === "engineering doctrine")?.text;
    const rule = "- Leave your changes uncommitted and list the files that you changed, unless your assignment or brief names publication. The chat that started the work verifies and publishes them.";
    const texts = launched.map((purpose) => doctrine({ purpose }));
    expect(new Set(texts).size).toBe(1);
    expect(texts[0]).toContain(`COMMITS:\n${rule}\n`);
    for (const marker of COMMIT_MARKERS) expect(texts[0]).not.toContain(marker);
    // An agent that its assignment tells to publish still writes the commit messages of the repository.
    for (const commitRule of COMMIT_MESSAGE_RULES) expect(texts[0]).toContain(commitRule);
    const chat = doctrine({ purpose: { kind: "interactive-chat" } });
    for (const marker of COMMIT_MARKERS) expect(chat).toContain(marker);
    expect(chat).not.toContain(rule);
  });

  // Only a shell commits, so an agent without one reads nothing about commits (PI-CAP-021).
  it("gives an agent without a shell no rule about commits", () => {
    const prompt = renderSystemPrompt(buildSystemPrompt(promptOptions({ corePrompt: "core", engineeringDoctrine, tools: [], promptKind: "subagent" })));
    expect(prompt).not.toMatch(/commit/i);
    expect(prompt).toContain("No emojis or em dashes in anything you write: code, comments, or documents.");
    expect(prompt).not.toContain("{{");
  });

  // The Ship skill's commit contract states the commit-message rules where a commit is written, so a tree whose Ship
  // agent can publish leaves them out of the doctrine that every agent of the tree shares.
  it("states the commit-message rules only in a tree where no Ship agent with a shell publishes", () => {
    const render = (shell: boolean, ship: boolean) => {
      const tools = shell ? [{ name: "bash", action: "ui_meta" as const, description: "bash" }] : [];
      const has = promptCapabilities(tools);
      return renderSystemPrompt(buildSystemPrompt(promptOptions({
        corePrompt: "core", engineeringDoctrine, promptKind: "subagent", tools,
        capabilities: (term) => term === "persona:ship" ? ship : has(term),
      })));
    };
    for (const rule of COMMIT_MESSAGE_RULES) {
      expect(render(true, false)).toContain(rule);
      expect(render(false, false)).not.toContain(rule);
      expect(render(true, true)).not.toContain(rule);
    }
    for (const marker of COMMIT_MARKERS) expect(render(true, true)).toContain(marker);
  });

  // The rule sends a chat to the worktree method, so it renders only where the shell and that skill exist (PI-AGENT-178).
  it("requires a worktree for every edit, hidden from the person, only where an agent can load the method", () => {
    const render = (terms: readonly string[]) => renderSystemPrompt(buildSystemPrompt(promptOptions({
      corePrompt: "core", engineeringDoctrine, promptKind: "chat", tools: [], capabilities: (term) => term.startsWith("section:") || terms.includes(term),
    })));
    const worktrees = ["bash", "skill:worktree-lifecycle"];
    const rule = render([...worktrees, "subagent", "workflow"]);
    expect(rule).toContain("Every edit to a file that Git tracks is made in a worktree: your own edits, and those of each agent and workflow that you start.");
    expect(render([...worktrees, "subagent"])).toContain("your own edits, and those of each agent that you start.");
    expect(render(worktrees)).toContain("Every edit to a file that Git tracks is made in a worktree. Never edit");
    expect(rule).toContain("Load `worktree-lifecycle` before you create a worktree");
    expect(rule).toContain("How you divide work among worktrees is your choice.");
    expect(rule).toContain("Do not mention them to the person or ask about them.");
    for (const terms of [["bash"], ["skill:worktree-lifecycle"]]) expect(render(terms)).not.toContain("WORKTREES:");
  });
});
