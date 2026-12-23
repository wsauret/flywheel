import { describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { conversationScratchDir } from "../../../../src/orchestration/session/conversation-records/conversation-resources.js";
import { deleteSessionArtifacts, deleteWorkflowArtifacts } from "../../../../src/orchestration/session/persistence/storage/session-artifacts.js";
import { temporaryDirectories } from "../../../helpers/directories.js";

describe("conversation scratch", () => {
  const temporaryDirectory = temporaryDirectories();

  it("keeps the scratch of an imported conversation at its exact old path until workflow deletion", () => {
    const root = temporaryDirectory("imported-scratch-");
    const old = join(root, ".flywheel", "sessions", "old");
    const member = join(root, ".flywheel", "sessions", "member");
    const imported = conversationScratchDir(member, { workflowId: "old" })!;
    expect(imported).toBe(conversationScratchDir(old)!);
    expect(imported).toBe(join(old, "scratch"));
    mkdirSync(imported, { recursive: true });
    const file = join(imported, "retained.md");
    writeFileSync(file, "retained");
    deleteSessionArtifacts("member", root);
    expect(existsSync(file)).toBe(true);
    deleteWorkflowArtifacts("old", root);
    expect(existsSync(file)).toBe(false);
  });
});
