import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { readSkillResource } from "../../../src/workflows/skills/skill-context.js";
import { bodyFor, bundled } from "./_bundled-skills.js";

describe("capability branches of bundled skill packages", () => {
  it("offers each delivery route only to an agent that can take it", () => {
    const design = bundled.get("design");
    const subagentRoute = "   - a subagent;";
    const workflowRoute = "   - a workflow file that you write when later agents read earlier results, only when no open question remains and no milestone needs discovery, experiments, spikes, or proof-of-concept work.";

    const allOn = bodyFor(design);
    expect(allOn).toContain(`   - inline;\n${subagentRoute}\n${workflowRoute}\n`);
    const inlineOnly = bodyFor(design, ["subagent", "workflow"]);
    expect(inlineOnly).toContain("select exactly one implementation route:\n   - inline;\n\n   Use the lightest route");
    expect(inlineOnly).not.toContain("workflow file");
    expect(inlineOnly).not.toContain("Advisor");
    expect(bodyFor(design, ["workflow"])).toContain(`   - inline;\n${subagentRoute}\n\n`);
  });

  it("keeps each capability-specific method branch for the agents that hold it", () => {
    const branches = [
      { id: "code-review", term: "workflow", text: "Dispatch them as subagents and never launch a workflow for the review", kept: "Dispatch every selected reviewer in parallel.\nUse self-contained prompts" },
      { id: "worktree-lifecycle", term: "persona:ship", text: "dispatch `ship` once without forked history", kept: "publish the selected files yourself from the existing worktree" },
      { id: "design", term: "subagent", text: "Also offer `Advisor review first`; on it, ask the Advisor whether the design and route need a material change.", kept: "ask the person to choose `Approve and continue` or `Revise design`, where `Revise design` takes their text.\nA text answer that rejects the approach" },
      { id: "implementation-planning", term: "bash", text: "Bound a slow command with the bash tool's timeout parameter.", kept: "never prefix the `timeout` shell utility, which is absent on macOS." },
      { id: "design-by-experiment", term: "optimize", text: "`optimize`", kept: "Replay the current approach first" },
      { id: "design-by-experiment", term: "bash", text: "METRIC name=value", kept: "Replay the current approach first" },
    ];
    for (const branch of branches) {
      const skill = bundled.get(branch.id);
      expect(bodyFor(skill)).toContain(branch.text);
      const off = bodyFor(skill, [branch.term]);
      expect(off).not.toContain(branch.text);
      expect(off).not.toMatch(/\{\{(?:if:|else\}|end\})/);
      expect(off).toContain(branch.kept);
    }
  });

  it("offers research facets through exactly the delegation routes the agent holds", () => {
    const research = bundled.get("research");
    const explorers = "Dispatch one `explorer` per facet in its enumerative mode, all in one turn.";
    const workflow = "run two or more facets as one workflow instead of any other dispatch for them";
    const sequential = "Research the facets one at a time.";
    const comparison = "comparison pattern";
    const routes = (off: readonly string[]) => {
      const body = bodyFor(research, off);
      expect(body).not.toMatch(/\{\{(?:if:|else\}|end\})/);
      const hasExplorer = !off.includes("subagent") && !off.includes("type:explorer");
      const search = body.indexOf("Search the public web first");
      expect(search).toBeGreaterThan(0);
      const workflowRoute = "launch the Discover workflow";
      const parallelRoute = "send one `explorer` per angle";
      const soloRoute = "Research the angles one at a time";
      const expected = !off.includes("workflow") ? workflowRoute : hasExplorer ? parallelRoute : soloRoute;
      expect([workflowRoute, parallelRoute, soloRoute].filter((route) => body.includes(route))).toEqual([expected]);
      expect(body.indexOf(expected)).toBeLessThan(search);
      expect(body).toContain("web({search_query:");
      expect(body.includes("Start each discovery brief with `Discover mode`")).toBe(!off.includes("workflow"));
      expect(body.includes("persona: explorer")).toBe(hasExplorer && !off.includes("workflow"));
      const trials = !off.some((term) => ["workflow", "bash", "read", "list", "skill:workflow-authoring"].includes(term));
      expect(body.includes("synthesis model selection rule for independent evaluation")).toBe(trials);
      expect(body.includes("run the comparison in a workflow")).toBe(trials);
      expect(bodyFor(research, [...off, "skill:design-by-experiment"]).includes(comparison)).toBe(trials);
      expect(body.includes("model: powerful")).toBe(!off.includes("workflow"));
      expect(body.includes("effort: xhigh")).toBe(!off.includes("workflow"));
      if (!hasExplorer) {
        expect(body).not.toMatch(/explorer|subagent/i);
        expect(body).toContain("Prefer empirical evidence over static reasoning");
        expect(body).toContain("Research each facet this way: enumerate first");
        expect(body).toContain("Combine the facet findings into one picture");
      } else {
        expect(body).toContain("This skill owns the research explorer dispatch");
        expect(body).toContain("Combine explorer findings into one picture");
      }
      return [explorers, workflow, sequential].filter((route) => body.includes(route));
    };
    const offline = bodyFor(research, ["web"]);
    expect(offline).not.toContain(comparison);
    expect(offline).not.toContain("web({search_query:");
    expect(offline).not.toContain("launch the Discover workflow");
    expect(offline).toContain("report the gap");
    const measured = bodyFor(research);
    const scoring = measured.indexOf("load `design-by-experiment`");
    expect(scoring).toBeGreaterThan(measured.indexOf("read the complete synthesis before choosing a test"));
    expect(scoring).toBeLessThan(measured.indexOf("run the comparison in a workflow"));
    expect(measured).toContain("one comparison, not a second run");
    expect(measured).not.toContain(comparison);
    expect(measured).not.toContain("compare-experiments.workflow.yaml");
    const withoutScoring = bodyFor(research, ["skill:design-by-experiment"]);
    expect(withoutScoring).not.toContain("design-by-experiment");
    expect(withoutScoring).toContain("identical workloads, conditions and criteria");
    expect(withoutScoring).toContain("run the comparison in a workflow instead of inline");
    expect(withoutScoring).toContain("comparison pattern if `workflow-authoring` offers it");
    for (const missing of ["skill:workflow-authoring", "read", "list"]) {
      expect(routes([missing])).toEqual([explorers, workflow]);
    }
    // With both routes, the workflow paragraph takes precedence over the per-facet dispatch.
    expect(routes([])).toEqual([explorers, workflow]);
    expect(routes(["bash"])).toEqual([explorers, workflow]);
    expect(routes(["workflow"])).toEqual([explorers]);
    expect(routes(["subagent"])).toEqual([workflow]);
    expect(routes(["subagent", "workflow"])).toEqual([sequential]);
    expect(routes(["type:explorer"])).toEqual([workflow]);
    expect(routes(["type:explorer", "workflow"])).toEqual([sequential]);
  });

  it("tells only an agent that can dispatch how workflow-authoring grants personas", () => {
    const skill = bundled.get("workflow-authoring");
    if (skill?.source.kind !== "filesystem") throw new Error("workflow-authoring loads from its bundle directory");
    const grant = "| `subagents` | Beside `brief`: the personas that the agent may dispatch as subagents, which composing a skill never grants and the skeletons under `references/` omit.";
    expect(bodyFor(skill)).toContain(grant);
    const off = bodyFor(skill, ["subagent"]);
    expect(off).not.toMatch(/subagent/i);
    expect(off).not.toMatch(/\{\{(?:if:|else\}|end\})/);
    expect(off).toContain("| `writes` |");
    // References name the personas a phase may use and leave the key to the
    // conditioned body.
    const { canonicalDir } = skill.source;
    const references = skill.resources.filter(({ path }) => path.startsWith("references/"));
    expect(references.map(({ path }) => path)).toEqual(expect.arrayContaining(["references/implement-briefs.md", "references/review-briefs.md", "references/spec-briefs.md"]));
    for (const { path } of references) expect(readFileSync(join(canonicalDir, path), "utf8"), path).not.toMatch(/subagent/i);
  });

  // Every persona needs Subagents, and code-review dispatches reviewer personas,
  // so a launch from an agent without Subagents refuses a persona-bearing file.
  it("steers workflow-authoring to personas only for an agent that can run them", () => {
    const skill = bundled.get("workflow-authoring");
    if (skill?.source.kind !== "filesystem") throw new Error("workflow-authoring loads from its bundle directory");
    const personaSteering = ["runs as its reviewer persona", "| `persona` |", "examples/lens-review.workflow.yaml", "references/review-briefs.md", "references/implement-briefs.md", "references/spec-briefs.md"];
    const allOn = bodyFor(skill);
    for (const text of personaSteering) expect(allOn).toContain(text);
    // The model seat resolves the persona's settings before Workflow Agent.
    expect(allOn).toContain("they follow\npersona settings, then\nWorkflow Agent.");
    const reviewRow = (body: string) => body.split("\n").find(line => line.startsWith("| Review:"));
    expect(reviewRow(allOn)).toBeDefined();
    const off = bodyFor(skill, ["subagent", "skill:code-review"]);
    for (const text of [...personaSteering, "persona", "examples/build-review-loop.workflow.yaml", "`code-review`", "code-review]"]) expect(off, text).not.toContain(text);
    expect(reviewRow(off)).toEqual(reviewRow(allOn));
    expect(off).toContain("`code-review-method` or `plan-review` with the principles skill of the lens that a review brief names");
    expect(off).toContain("they follow\nWorkflow Agent.");
    // A resource renders its markers for its reader, as the body does, so no marker reaches an agent.
    for (const { path } of skill.resources) expect(readSkillResource(skill, path, 0, Number.MAX_SAFE_INTEGER, () => true).content, path).not.toMatch(/^\s*\{\{(?:if:|else\}|end\})/m);
  });
});
