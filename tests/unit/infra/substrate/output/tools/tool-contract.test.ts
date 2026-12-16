import { describe, it, expect } from "bun:test";
import { getToolDisplay, resolveToolRowPresentation } from "../../../../../../src/infra/substrate/output/tools/tool-display-registry.js";

describe("registry", () => {
  it("resolves a mixed-case tool to display metadata without execution fields", () => {
    const display = getToolDisplay("READ");
    expect(display.displayName).toBe("Read");
    expect(display).not.toHaveProperty("execute");
    expect(display).not.toHaveProperty("inputSchema");
    expect(display).not.toHaveProperty("description");
  });

  it("names a write of a handoff path Write Handoff", () => {
    const handoffPath = "/project/.flywheel/sessions/abc-123/worker_1.json";
    expect(resolveToolRowPresentation("Write", { path: handoffPath }, "/project").presentation.name).toBe("Write Handoff");
  });
});
