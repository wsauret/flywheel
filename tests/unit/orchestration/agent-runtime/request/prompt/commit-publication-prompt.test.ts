import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadEngineeringDoctrine } from "../../../../../../src/infra/definitions/agent-assets/system-prompt.js";
import { buildSystemPrompt } from "../../../../../../src/orchestration/agent-runtime/request/prompt/system-prompt.js";
import { renderSystemPrompt } from "../../../../../../src/orchestration/agent-runtime/llm/system-prompt-tiers.js";
import { testDirectories } from "../../../../../helpers/directories.js";
import { promptOptions } from "../../../../../helpers/prompt-capabilities.js";

const promptRealmPath = mkdtempSync(join(tmpdir(), "commit-publication-prompt-"));
const engineeringDoctrine = loadEngineeringDoctrine(testDirectories(promptRealmPath));
const COMMIT_MARKERS = [
  "A repository-changing unit is complete only when relevant verification passes and the unit is committed and pushed.",
  "Publish each unit before starting another unit or reporting completion.",
  "publish with `commit + push` without asking for a publication-mode decision",
  "Run the repository's standard gates first.",
  "If unrelated concurrent work makes a global gate fail, prove that the failure is unrelated",
  "run the narrowest relevant tests and lint or type checks for the unit's changed files, then publish the unit.",
  "Unrelated concurrent failures are not blockers.",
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
});
