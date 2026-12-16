import { describe, it, expect } from "bun:test";
import { safeParse } from "../../../helpers/schema-assertions.js";
import {
  SessionLifecycleStateSchema,
  isResumable,
} from "../../../../src/orchestration/session/metadata/types";

describe("SessionLifecycleStateSchema", () => {
  it("rejects unknown and old state strings", () => {
    for (const old of ["running", "paused", "completed", "new", "work:active", "chat:idle", "archived", "trashed"]) {
      const result = safeParse(SessionLifecycleStateSchema, old);
      expect(result.success).toBe(false);
    }
  });
});

describe("isResumable", () => {
  it("returns true for inactive sessions", () => {
    expect(isResumable("inactive")).toBe(true);
  });

  it("returns false for active sessions", () => {
    expect(isResumable("active")).toBe(false);
  });
});
