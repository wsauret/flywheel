import { describe, expect, it } from "bun:test";
import {
  parseSkillFact,
  skillCleanupCompletedFact,
} from "../../../../src/workflows/skills/skill-facts.js";

const CORE = { version: 1 as const, sha256: "a".repeat(64), bytes: 10 };
const MANIFEST = [{ id: "core", packageIdentity: { sha256: "b".repeat(64), bytes: 10 } }] as const;

describe("skill cleanup facts", () => {
  it("stores the exact sorted core manifest in version 4 completion", () => {
    const fact = skillCleanupCompletedFact({ coreIdentity: CORE, coreManifest: MANIFEST, ownerId: "owner", token: "token", completedAt: 2 });
    expect(parseSkillFact(fact)).toEqual(fact);
    expect(() => parseSkillFact({ ...fact, payload: { ...fact.payload, coreManifest: MANIFEST.toReversed() } })).not.toThrow();
    expect(() => parseSkillFact({ ...fact, payload: { ...fact.payload, extra: true } })).toThrow();
  });
});
