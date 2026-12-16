import { describe, expect, it } from "bun:test";
import { repoDefinitions } from "../../helpers/project-definitions.js";
import { renderSkillClosure } from "../../../src/workflows/skills/skill-render.js";
import { readSrcFile } from "../../fixtures/read-src-file.js";

function composedSkill(id: string): string {
  return renderSkillClosure([id], repoDefinitions().skills(), id, () => true).join("\n\n");
}

describe("workflow prompt hygiene", () => {
  it("composes diagnosis and one confidence rubric with fresh verification for debugging", () => {
    const method = composedSkill("systematic-debugging");
    expect(method).toContain("Do not ask the user for a reproduction or verification command");
    expect(method).toMatch(/session, run, request, trace, or error identifiers.*event store, trace store, or logs/i);
    expect(method.match(/High when the full causal chain is confirmed with a tested prediction/gi)).toHaveLength(1);
    expect(method).toMatch(/fresh verification/i);
    expect(method).not.toMatch(/Reuse current focused GREEN evidence/i);
  });

  describe("composed code review", () => {
    const body = composedSkill("code-review");

    it("sizes the reviewer roster by change size and specialist triggers", () => {
      expect(body).toMatch(/1,500 changed lines or fewer.*Dispatch no reviewer/);
      expect(body).toMatch(/a plan with one milestone.*`reviewer-plan-quality` alone/);
      expect(body).toMatch(/more than 1,500 changed lines or one that a person asks you to review.*optional reviewer whose named trigger matches/);
      expect(body).toContain("the one review of a diff above 1,500 changed lines is never skipped");
      expect(body).toContain("A change gets one review. Verify the fixes instead of reviewing the change again");
      expect(body).toContain("A fix for a review finding is never such a correction.");
      expect(body).toMatch(/`reviewer-plan-security`:.*secrets or credentials.*path and file handling/i);
      expect(body).toMatch(/`reviewer-plan-performance`:.*three or more milestones/i);
      expect(body).toMatch(/`reviewer-code-design` or `reviewer-plan-design`:.*rendered interface.*user-facing copy/i);
      expect(body).toContain("`reviewer-uat`, code only");
    });

    it("assigns claims before dispatch and requires evidence for unresolved claims", () => {
      expect(body).toContain("Assign each claim to a selected reviewer; in the no-reviewer tier, verify each one yourself");
      expect(body).toContain("ASSIGNED CLAIMS");
      expect(body).toMatch(/investigate ambiguous, incomplete, or unverified evidence.*targeted commands or mechanism verification/i);
      expect(body).toMatch(/concrete failure mode.*do not leave the evidence gap for the repair to close/i);
      expect(body).toMatch(/acceptance criterion still cannot be verified.*narrowest command or probe attempted/i);
      expect(body).toMatch(/do not defer an unverified acceptance claim to the repair/i);
    });

    it("puts the failure format, evidence routing and user constraints inside the reviewer dispatch", () => {
      const dispatch = body.split("## Reviewer Protocol")[1]?.split("```")[1];
      expect(dispatch).toContain("Reviewers emit prose findings");
      expect(dispatch).toContain("<Principle name>. <Intent>. <Observation>. <Reasoning>.");
      expect(dispatch).toContain("These route to reviewer-mechanism in wave 2");
      expect(dispatch).toContain("The supplied user requirements and Design intent bind you");
      expect(dispatch).toContain("do not propose an alternative; propose only where the user was silent");
      expect(dispatch).toContain("principled extension, not an implementation error");
      expect(body.match(/starts with `Deferred:`/g)).toHaveLength(1);
    });

    // PI-AGENT-126, ARCH-AGENCY-023: reviewers do not decide acceptance.
    it("ranks findings by impact before selecting a remedy, not by reviewer votes", () => {
      expect(body).toContain("give no weight to the severity, priority, or urgency that the reviewer assigned");
      expect(body).toContain("each finding that a reviewer rated P1 or P2 and that you dropped, deferred, or downgraded");
      expect(body).toMatch(/P3 findings are opt-in.*improves correctness or elegance/i);
      expect(body).toContain("Drop style preferences, hypothetical hardening, theoretical scale concerns, optional robustness");
      expect(body).toMatch(/Apply the mechanism verdicts[\s\S]+Arbitrate remedy shapes after evidence settles/);
      expect(body).toContain("explicit requirements and confirmed correctness, security, data-integrity, performance, and runtime constraints as hard gates");
      expect(body).toContain("fewest new owners, states, layers, abstractions, and failure branches");
      expect(body).toContain("Never union reviewer fixes or count reviewer agreement");
    });

    it("composes structural fixes with a sweep of the integrated plan", () => {
      expect(body).toContain("Group actionable findings by shared structural cause, not by file");
      expect(body).toContain("walk the whole merged plan once, including content no reviewer flagged");
      expect(body).toContain("design-cited or codebase-cited");
      expect(body).toContain("Specialist-driven defensive complexity");
    });
  });

  it("gives individual reviewers the evidence method without parent orchestration", () => {
    const method = composedSkill("code-review-method");
    expect(method).toContain("# Skill: elegance-review-principles");
    expect(method).toContain("Get the actual diff");
    expect(method).toContain("Every finding names a concrete path and line");
    expect(method).toContain("tag it `UNVERIFIED`; the caller owns verification");
    expect(method).toContain("Live acceptance of the running product belongs to UAT");
    expect(method).toContain("Return `Findings:`");
    expect(method).toContain("Return `Clean:` with the target and evidence only when no actionable finding remains");
    expect(method).not.toMatch(/reviewer-mechanism|mechanism verifier|wave 2|synthesiz|Deferred:/i);
  });

  it("gives implementers authority to replan and investigate failed approaches", () => {
    const implementer = repoDefinitions().personas().get("implementer");
    if (implementer?.kind !== "persona") throw new Error("Expected the implementer persona");
    const skills = implementer.requiredSkills;
    expect(skills).toContain("implementation");
    const method = renderSkillClosure(skills, repoDefinitions().skills(), "implementer", () => true).join("\n\n");
    expect(method).toContain("Revise or drop the implementation plan");
    expect(method).toContain("failed planned approach require investigation and a revised attempt, not a blocked result");
    expect(method).toContain("Load the `implementation-planning` skill to plan the split.");
  });

  describe("implementation planning method", () => {
    // Planning has one reusable owner, not a workflow-specific copy.
    it("composes phase and verification planning from the implementation-planning method", async () => {
      const method = composedSkill("implementation-planning");
      const rules = await readSrcFile("agent-skills/implementation/SKILL.md");

      expect(method).toMatch(/one agent in one run/i);
      expect(method).toMatch(/roughly ten files/i);
      expect(method).toMatch(/repository-relative production and test files/i);
      expect(method).toContain("not a permission boundary");
      expect(method).toMatch(/transitive callers for API, schema, route, event, export, or configuration changes/i);
      expect(method).toMatch(/four or more components/i);
      expect(method).toMatch(/one canonical scenario per behavior/i);
      expect(method).toMatch(/Every milestone has the narrowest fresh runnable command/i);
      expect(method).toMatch(/Keep global acceptance separate/i);
      expect(method).toMatch(/No instance of <rejected-shape> in <scope>/);
      expect(method).toMatch(/never prefix the `timeout` shell utility, which is absent on macOS/i);
      expect(rules).toMatch(/never add a trailing newline[\s\S]{0,120}byte count you did not compute/i);
      expect(method).toMatch(/cannot pass checks without its consumer belongs with that consumer/i);
      expect(rules).toMatch(/recoverable from git, a diff, session artifacts, or tool logs/i);
      expect(method).not.toMatch(/handoff|prior step|earlier step/i);
      expect(rules).not.toMatch(/handoff|prior step|earlier step/i);

    });

  });

  it("composes one research dispatch protocol with independent, paths-only explorer briefs", () => {
    const protocol = composedSkill("research");
    expect(protocol.match(/Split the topic into 2-5 disjoint facets/g)).toHaveLength(1);
    expect(protocol.match(/Documentarian mode/g)).toHaveLength(1);
    expect(protocol).toContain("never set `model`");
    expect(protocol).toContain("paths, not file content");
    expect(protocol).toContain("under 100 lines");
  });
});
