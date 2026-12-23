import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadEngineeringDoctrine } from "../../../../../../src/infra/definitions/agent-assets/system-prompt.js";
import { buildSystemPrompt } from "../../../../../../src/orchestration/agent-runtime/request/prompt/system-prompt.js";
import { renderSystemPrompt } from "../../../../../../src/orchestration/agent-runtime/llm/system-prompt-tiers.js";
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

  it("gives a shell-less agent commit-message rules but no publication procedure", () => {
    const prompt = renderSystemPrompt(buildSystemPrompt(promptOptions({ corePrompt: "core", engineeringDoctrine, tools: [], promptKind: "subagent" })));
    expect(prompt).toContain("COMMITS:");
    expect(prompt).toContain("One commit per unit");
    for (const marker of COMMIT_MARKERS) expect(prompt).not.toContain(marker);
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
      expect(render(false, true)).toContain(rule);
      expect(render(true, true)).not.toContain(rule);
    }
    for (const marker of COMMIT_MARKERS) expect(render(true, true)).toContain(marker);
  });

  // The rule sends a chat to the worktree method, so it renders only where the shell and that skill exist (PI-AGENT-178).
  it("requires worktrees, owned by the chat and hidden from the person, only where an agent can load the method", () => {
    const render = (terms: readonly string[]) => renderSystemPrompt(buildSystemPrompt(promptOptions({
      corePrompt: "core", engineeringDoctrine, promptKind: "chat", tools: [], capabilities: (term) => terms.includes(term),
    })));
    const rule = render(["bash", "skill:worktree-lifecycle"]);
    expect(rule).toContain("Every change to a Git repository is made in a worktree.");
    expect(rule).toContain("load `worktree-lifecycle` before your first edit");
    expect(rule).toContain("An agent that another agent started creates, merges, and removes no worktree.");
    expect(rule).toContain("Do not mention them to the person or ask about them.");
    for (const terms of [["bash"], ["skill:worktree-lifecycle"]]) expect(render(terms)).not.toContain("WORKTREES:");
  });
});
