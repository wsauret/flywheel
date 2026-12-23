import { describe, it, expect } from "bun:test";
import { isHandoffPath } from "../../../../src/infra/platform/files/paths";
import { getToolDisplay } from "../../../../src/infra/substrate/output/tools/tool-display-registry";

describe("isHandoffPath", () => {
  it("matches a custom-named handoff payload (e.g. plan.json) under the session directory", () => {
    expect(isHandoffPath("/x/.flywheel/sessions/f6648678-361d-4b22-a9b9-61622531cbf5/plan.json")).toBe(true);
  });

  it("rejects a .flywheel path that is not a JSON file in a session dir", () => {
    expect(isHandoffPath("/project/.flywheel/sessions/abc-123/context.md")).toBe(false);
  });

  it("returns false for undefined", () => {
    expect(isHandoffPath(undefined)).toBe(false);
  });
});

it("prefers an unknown tool's subject, then description, then first string for its detail", () => {
  const { getDetail } = getToolDisplay("SomeRandom");
  if (!getDetail) throw new Error("Missing unknown-tool detail");
  const cwd = "/home/user/project";
  expect(getDetail({ foo: "other", description: "desc", subject: "subject" }, cwd)).toBe("subject");
  expect(getDetail({ foo: "other", description: "desc" }, cwd)).toBe("desc");
  expect(getDetail({ foo: 42, bar: "hello", baz: "later" }, cwd)).toBe("hello");
  expect(getDetail({ foo: 42 }, cwd)).toBeNull();
});

it("renders a mixed-case subagent dispatch as an agent block", () => {
  const render = getToolDisplay("SubAgent").rendersAsAgentBlock;
  expect(typeof render === "function" && render({ persona: "explorer" })).toBe(true);
});
