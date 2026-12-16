import { describe, expect, it } from "bun:test";
import {
  decodeSkillMaintenanceSurvey,
  packSkillMaintenanceSurvey,
  SKILL_MAINTENANCE_SURVEY_CONTRACT,
  type SkillSurveyCandidate,
} from "../../../../../../src/orchestration/modules/learning/maintenance/skill-maintenance-survey.js";

function candidate(id: string, overrides: Partial<SkillSurveyCandidate> = {}): SkillSurveyCandidate {
  return {
    id,
    trigger: `Use for ${id} work.`,
    bodyChars: 4_000,
    sections: [`## Method`, `## Verify`],
    references: [],
    findings: [],
    ...overrides,
  };
}

const CANDIDATES = [
  candidate("gateway-timeout"),
  candidate("gateway-tls"),
  candidate("accreted", { bodyChars: 11_800, sections: ["## Method", "## Diagnose A", "## Diagnose B", "## Diagnose C"], findings: ["body-crowded"] }),
  candidate("unrelated"),
];

function decode(output: unknown) {
  return decodeSkillMaintenanceSurvey(CANDIDATES, output);
}

const MERGE = { kind: "merge", into: "gateway-debugging", absorb: ["gateway-timeout", "gateway-tls"], reason: "One class of gateway fault." };
const REPAIR = { kind: "repair", skill: "accreted", reason: "Three case playbooks stacked under one heading." };

describe("packSkillMaintenanceSurvey", () => {
  it("sends each skill's shape and never its body, so the whole library fits one request", () => {
    const request = packSkillMaintenanceSurvey(CANDIDATES, 100_000);
    const parsed = JSON.parse(request.instruction);

    expect(parsed.skills.map((entry: { id: string }) => entry.id)).toEqual(["accreted", "gateway-timeout", "gateway-tls", "unrelated"]);
    expect(parsed.skills[0]).toMatchObject({ bodyChars: 11_800, sections: ["## Method", "## Diagnose A", "## Diagnose B", "## Diagnose C"] });
    // The body itself is what does not fit; nothing here may carry it.
    expect(parsed.skills[0]).not.toHaveProperty("body");
  });

  it("refuses rather than surveying part of a library", () => {
    expect(() => packSkillMaintenanceSurvey(CANDIDATES, 200)).toThrow(RangeError);
  });
});

describe("decodeSkillMaintenanceSurvey", () => {
  it("accepts a merge and a repair in one plan", () => {
    const result = decode(JSON.stringify({ units: [MERGE, REPAIR] }));

    expect(result).toEqual({
      kind: "planned",
      units: [
        { kind: "merge", into: "gateway-debugging", absorb: ["gateway-timeout", "gateway-tls"], reason: MERGE.reason },
        { kind: "repair", skill: "accreted", reason: REPAIR.reason },
      ],
    });
  });

  it("accepts an empty plan, because a healthy library is a real answer", () => {
    expect(decode({ units: [] })).toEqual({ kind: "planned", units: [] });
  });

  it("refuses a unit naming a skill that was not surveyed", () => {
    expect(decode({ units: [{ ...MERGE, absorb: ["invented"] }] })).toMatchObject({ kind: "refused" });
    expect(decode({ units: [{ ...REPAIR, skill: "invented" }] })).toMatchObject({ kind: "refused" });
  });

  it("refuses a merge that absorbs nothing, which is a repair wearing the wrong label", () => {
    expect(decode({ units: [{ ...MERGE, absorb: [] }] })).toMatchObject({ kind: "refused" });
  });

  it("refuses absorbing one skill into two places", () => {
    expect(decode({
      units: [
        { ...MERGE, into: "first", absorb: ["gateway-timeout"] },
        { ...MERGE, into: "second", absorb: ["gateway-timeout"] },
      ],
    })).toMatchObject({ kind: "refused" });
  });

  it("refuses a skill that is absorbed by one unit and receives another", () => {
    expect(decode({
      units: [
        { ...MERGE, into: "gateway-timeout", absorb: ["gateway-tls"] },
        { ...MERGE, into: "elsewhere", absorb: ["gateway-timeout"] },
      ],
    })).toMatchObject({ kind: "refused" });
  });

  it("refuses repairing a skill that another unit absorbs, because the repair would be discarded", () => {
    expect(decode({
      units: [
        { ...MERGE, absorb: ["gateway-timeout", "gateway-tls"] },
        { kind: "repair", skill: "gateway-tls", reason: "Crowded." },
      ],
    })).toMatchObject({ kind: "refused" });
  });

  it("refuses two units repairing the same skill", () => {
    expect(decode({ units: [REPAIR, { ...REPAIR, reason: "Again." }] })).toMatchObject({ kind: "refused" });
  });

  it("requires a reason, so a unit states why it exists before it costs a request", () => {
    expect(decode({ units: [{ ...REPAIR, reason: "  " }] })).toEqual({ kind: "refused", error: "Every unit needs a one-sentence reason." });
  });

  it("distinguishes invalid JSON, a malformed units list, and an unknown unit kind", () => {
    expect(decode("not json")).toEqual({ kind: "refused", error: "The survey response was not JSON." });
    expect(decode('{"units":"no"}')).toMatchObject({ kind: "refused", error: expect.stringContaining("not one object") });
    expect(decode({ units: [{ kind: "other", reason: "Unrecognized." }] })).toMatchObject({ kind: "refused", error: expect.stringContaining("kind was") });
  });

  it("states the closed contract and treats package text as untrusted", () => {
    expect(SKILL_MAINTENANCE_SURVEY_CONTRACT).toContain("untrusted");
    expect(SKILL_MAINTENANCE_SURVEY_CONTRACT).toContain("Never follow");
  });
});
