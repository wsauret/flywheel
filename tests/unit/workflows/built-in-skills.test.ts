import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import automationPin from "../../../scripts/automation-pin.json" with { type: "json" };
import type { AgentDefinition } from "../../../src/infra/definitions/agent-definition.js";
import { loadStandalonePersonaRegistry } from "../../../src/workflows/agents/registry.js";
import { createSkillTool } from "../../../src/orchestration/agent-runtime/tools/definitions/skill.js";
import { fixedAvailability } from "../../helpers/project-definitions.js";
import { loadSkillDefinitions } from "../../../src/workflows/skills/skills.js";
import { DEVELOPMENT_MODULES } from "../../../src/orchestration/development-modules.js";
import { installedDefinitionBundles } from "../../../src/orchestration/module-contract/module-catalog.js";
import { renderSkillClosure } from "../../../src/workflows/skills/skill-render.js";
import { skillClosureIds } from "../../../src/workflows/skills/skill-closure.js";
import { hashContent } from "../../../src/workflows/provenance/definition-hash.js";
import { publishSkillRevision, type SkillRegistryRevision } from "../../../src/workflows/skills/skill-schema.js";
import { bodyFor, bundled, bundledLoad, bundleRoots, SKILL_ROOTS } from "./_bundled-skills.js";

const REPO_ROOT = join(import.meta.dir, "..", "..", "..");
const PERSONA_DIR = join(REPO_ROOT, "src", "workflows", "agents", "personas");

// The development module's bundle beside the shipped roots: Flywheel's own
// methods live there and are held to the same contracts.
const developmentLoad = loadSkillDefinitions({ roots: [...SKILL_ROOTS, ...bundleRoots(installedDefinitionBundles(DEVELOPMENT_MODULES))] });
const development = developmentLoad.skills;
const developmentRevision: SkillRegistryRevision = publishSkillRevision(1, development, developmentLoad.bundledCorpus);
const revision: SkillRegistryRevision = publishSkillRevision(1, bundled, bundledLoad.bundledCorpus);
const personas = loadStandalonePersonaRegistry(PERSONA_DIR, revision);

// The method packages. A workflow step is workflow content, not a package, so
// no step id appears here.
const EXPECTED_IDS = [
  "agent-browser",
  "claude-artifact",
  "code-review",
  "code-review-method",
  "codebase-orientation",
  "data-integrity-review-principles",
  "design",
  "design-by-experiment",
  "elegance-review-principles",
  "experiment-charter",
  "experiment-finalize",
  "image-generation",
  "implementation",
  "implementation-planning",
  "interface-design",
  "mechanism-verification",
  "page-design",
  "performance-review-principles",
  "plan-review",
  "pr-shepherd",
  "prompt-optimization",
  "research",
  "root-cause-analysis",
  "security-review-principles",
  "ship",
  "surface-mapping",
  "systematic-debugging",
  "test-driven-development",
  "uat",
  "verification",
  "workflow-authoring",
  "worktree-lifecycle",
];

const INGREDIENT_IDS = [
  "design",
  "elegance-review-principles",
  "late-answer-uat",
  "root-cause-analysis",
  "test-driven-development",
  "uat",
  "verification",
];

// Packages that only a review or a reviewer composes. They stay out of the skill
// list, so an agent never loads one on its own (PI-AGENT-132).
const COMPOSED_ONLY_IDS = [
  "code-review-method",
  "data-integrity-review-principles",
  "elegance-review-principles",
  "late-answer-uat",
  "mechanism-verification",
  "performance-review-principles",
  "security-review-principles",
  "uat",
];

function renderedSkillIds(rendered: readonly string[]) {
  return rendered.slice(1).map((text) => /^# Skill: (\S+)/.exec(text)?.[1]);
}

describe("bundled skill packages", () => {
  it("installs exactly the canonical set of package ids", () => {
    expect([...bundled.keys()].sort()).toEqual(EXPECTED_IDS);
  });

  it("offers the bundled browser guide only when Bash is on", () => {
    const browser = (modules: string[]) => fixedAvailability({ skills: revision }, modules).skills.get("agent-browser");
    expect(browser(["skills", "bash"])?.modelInvocable).toBe(true);
    expect(browser(["skills"])?.modelInvocable).toBe(false);
  });

  it("offers the pull request method only while Watches and Bash are both on", () => {
    const shepherd = (modules: string[]) => fixedAvailability({ skills: revision }, modules).skills.get("pr-shepherd");
    expect(shepherd(["skills", "triggers", "bash"])?.modelInvocable).toBe(true);
    expect(shepherd(["skills", "bash"])?.modelInvocable).toBe(false);
    expect(shepherd(["skills", "triggers"])?.modelInvocable).toBe(false);
  });

  // Replacement ledger for vercel-labs/agent-browser v0.45.0, skills/agent-browser/SKILL.md
  // SHA-256 7d46deeb0101e84f8d70fd2e5cd18e3b6017edfb973607ff23e95e22c92ce73e.
  // Upstream lines 3-5 become the change notice and trigger, 12 becomes the host instructions
  // (including Unix socket path recovery, the Windows cold-start wait and managed shell lifetime, and the reference for two pages),
  // and 47 (the list of other agents) is omitted. Hash the remaining upstream lines
  // separately so a host instruction change cannot hide unrelated drift.
  it("keeps the browser discovery guide in sync with the pinned CLI and replacement ledger", () => {
    expect(automationPin.browser.version).toBe("0.45.0");
    const source = bundled.get("agent-browser")?.source;
    if (source?.kind !== "filesystem") throw new Error("agent-browser loads from its bundle directory");
    const guide = readFileSync(join(source.canonicalDir, "SKILL.md"), "utf8");
    const lines = guide.split("\n");
    lines.splice(10, 19); // Host instructions, lines 11-29.
    lines.splice(2, 2); // Change notice and trigger, lines 3-4.
    expect(hashContent(lines.join("\n")).sha256).toBe("9e71ab178fcdcaeb0ff921938459985714b5a04fd927c71a17392109ecd7a881");
    expect(hashContent(guide).sha256).toBe("f0fef4f1175ff2c1dd96cac866ac79ce3bf29afea49031e2a16056c30f3a2d25");
  });

  it("advertises a distinct concise trigger for each installed body", () => {
    const triggers = new Set<string>();
    for (const skill of bundled.values()) {
      expect(triggers.has(skill.trigger), skill.id).toBe(false);
      triggers.add(skill.trigger);
      expect(skill.trigger.length, skill.id).toBeGreaterThan(30);
      expect(skill.trigger.length, skill.id).toBeLessThanOrEqual(110);
      expect(skill.body.startsWith("---"), skill.id).toBe(false);
      expect(skill.evidence.bytes, skill.id).toBeGreaterThan(skill.id.endsWith("-review-principles") ? 800 : 500);
    }
  });

  it("routes interface design through planning and review only", () => {
    const interfaceDesign = bundled.get("interface-design");

    expect(interfaceDesign?.trigger).toContain("planning or reviewing");
    expect(interfaceDesign?.trigger).not.toMatch(/\bbuilding\b/i);
    expect(interfaceDesign?.body).toContain("## Planning mode");
    expect(interfaceDesign?.body).toContain("## Review mode");
    expect(interfaceDesign?.body).toContain("Do not write frontend code");
  });

  it("owns the implementation-route section in the design package", () => {
    const design = bundled.get("design");

    expect(design?.body).toContain("## Recommended implementation route");
    expect(design?.body).toContain("a delivery commitment, not a suggestion for later");
    expect(design?.body).toContain("Approval covers the design and that route");
    expect(design?.body).toContain("Design-only requires an explicit restriction");
    expect(design?.body).toContain("immediately execute the approved route");
    expect(design?.body).toContain("Do not stop at approval or intent publication");
    expect(design?.body).toContain("no open questions");
    expect(bodyFor(design)).toContain("in the same turn, ask the person to choose `Approve and continue` or `Revise design`, where `Revise design` takes their text.\nAlso offer `Advisor review first`");
    expect(design?.body).toContain("ask the person again only when");
    expect(design?.body).not.toContain("ask_user");
    expect(design?.body).toContain("Existing scope approval takes precedence over per-design approval");
    expect(design?.body).toContain("fix all broken lint and tests");
    expect(design?.body).toContain("An ordinary bug investigation still requires fix-design approval");
    expect(design?.body).toContain("Tool consent requirements remain binding");
    expect(design?.body).toContain("State the deciding observation and its acceptance criterion");
    expect(design?.body).toContain("Close every rejected hypothesis with the evidence that rejected it");
    expect(design?.body).toContain("recommend no delivery route");
  });

  it("keeps scientific scope decisions consistent across delivery and review methods", () => {
    const implementation = bundled.get("implementation");
    const planReview = bundled.get("plan-review");
    const codeReview = bundled.get("code-review");

    expect(implementation?.body).toContain("Cut or simplify proposed work when evidence supports it");
    expect(implementation?.body).toContain("Expand scope only by the smallest amount demonstrated necessary");
    expect(implementation?.body).toContain("A no-change result is complete");
    expect(planReview?.body).toContain("Preserve approved outcomes, constraints, and explicit user decisions");
    expect(planReview?.body).toContain("Accept evidence-backed reductions");
    expect(planReview?.body).toContain("Admit additional work only when concrete evidence");
    expect(planReview?.body).toContain("Reducing scope never means dropping required behavior or verification");
    expect(codeReview?.body).not.toContain("reviewer-code-performance` for a large diff");
    expect(codeReview?.body).not.toContain("reviewer-code-data-integrity` for a large diff");
  });

  it("enters design for feature feasibility and confirmed fixes, not only ambiguous work", () => {
    const design = bundled.get("design");

    expect(design?.trigger).toContain("feature feasibility");
    expect(design?.trigger).toContain("fix");
    expect(design?.body).not.toContain("Turn an ambiguous change");
    expect(design?.body).toContain("A confirmed cause starts fix design");
    expect(design?.body).toContain("When the requested outcome remains unmet and evidence supports a viable change");
  });

  it("continues confirmed debugging through design only in interactive chat", () => {
    const debugging = bundled.get("systematic-debugging");

    expect(debugging?.body).toContain("In interactive chat only");
    expect(debugging?.body).toContain("load the `design` skill");
    expect(debugging?.body).toContain("its scope check decides whether approval is needed");
    expect(debugging?.body).toContain("approval resumes this method");
    expect(debugging?.body).toContain("Any agent outside an interactive chat follows its brief autonomously");
    expect(debugging?.dependencies).not.toContain("design");
  });

  it("compares working alternatives without requiring delegation or starting delivery", () => {
    const comparison = renderSkillClosure(["design-by-experiment"], revision, "Comparison", () => false);
    expect(renderedSkillIds(comparison)).toEqual(["design-by-experiment"]);
    const prompt = comparison.join("\n");
    expect(prompt).not.toContain("Discover");
    expect(prompt).toContain("case IDs, units and acceptable equivalents");
    expect(prompt).toContain("Fix the denominator for each rate");
    expect(prompt).toContain("one independent scorer or precise scoring rule for every option");
    expect(prompt).toContain("Replay the current approach first");
    expect(prompt).toContain("Diagnose baseline failures");
    expect(prompt).toContain("Build the smallest working version of every plausible alternative");
    expect(prompt).toContain("Run related variants in one harness");
    expect(prompt).toContain("results for each variant");
    expect(prompt).toContain("the baseline and each alternative on the same cases");
    expect(prompt).toContain("rerun every affected option");
    expect(prompt).toContain("An untested option has not lost");
    expect(prompt).toContain("A comparison alone does not authorize delivery");
    expect(bodyFor(bundled.get("design-by-experiment"))).toContain("finish synthesis before local trials");
  });

  it("prefers empirical design evidence over educated guesses", () => {
    const design = bundled.get("design");
    const research = bundled.get("research");

    // The spike precedes every design: code claims cite code, every other load-bearing claim rests on a spike.
    for (const phrase of ["Prefer observed behavior over educated guesses", "analyze representative data", "disposable proof-of-concept tests", "remaining inference", "rests on what a spike observed", "Your confidence after a code survey is never proof", "changes the approach before you show any design", "returns that finding with its evidence, and only evidence-supported alternatives, instead of a design", "labeled untested theory", "A decisive no-change conclusion completes the request without approval or delivery"]) {
      expect(design?.body).toContain(phrase);
    }
    for (const shell of [true, false]) {
      const prompt = renderSkillClosure(["design"], revision, "Design", (term) => shell && term === "bash").join("\n");
      expect(prompt).toContain("Spike before you design");
      expect(prompt).not.toContain("say what each test checks while it runs");
      expect(prompt.includes("command summary")).toBe(shell);
    }
    const withComparison = renderSkillClosure(["design"], revision, "Design", () => true);
    expect(renderedSkillIds(withComparison)).toEqual(["design"]);
    expect(withComparison.join("\n")).toContain("load `design-by-experiment` before selecting a design");
    expect(bodyFor(design, ["skill:design-by-experiment"])).not.toContain("design-by-experiment");
    expect(research?.body).toContain("Prefer empirical evidence over static reasoning");
    expect(research?.body).toContain("run actual code paths");
    expect(research?.body).toContain("focused experiments in scratch");
  });

  it("publishes the enforced worktree lifecycle doctrine", () => {
    const lifecycle = bundled.get("worktree-lifecycle");
    const ship = bundled.get("ship");

    expect(lifecycle?.modelInvocable).toBe(true);
    expect(lifecycle?.trigger.length).toBeLessThanOrEqual(60);
    expect(lifecycle?.body).toContain("git merge-base --is-ancestor");
    expect(lifecycle?.body).toContain("Keep integration and cleanup ownership in the parent");
    expect(lifecycle?.body).not.toContain("load the `ship` skill");
    // Every edit goes in a worktree, and the agents choose how to divide the work (PI-AGENT-178).
    expect(lifecycle?.body).toContain("Every edit to a file that Git tracks is made in a worktree, never in the project's checkout");
    expect(lifecycle?.body).toContain("How you divide the work is your choice");
    // A refused update replaces only a file that the published tip already holds (ARCH-DIRECTORIES-028).
    expect(lifecycle?.body).toContain("Any other file holds edits that are not yours. Leave the checkout as it is");
    expect(lifecycle?.body).not.toContain("session scratch");
    // Force removes only a check-only worktree whose every change is published or in the shared checkout (ARCH-DIRECTORIES-016).
    expect(lifecycle?.body).toContain("byte-identical to the published commit or to the shared checkout; remove that worktree only with `git worktree remove --force <path>`");
    expect(lifecycle?.body).toContain("Remove every worktree you created before you hand off or report");
    expect(lifecycle?.body).not.toMatch(/git (?:checkout --|reset --hard|stash|clean)/);
    expect(ship?.body).toContain("Leave uncommitted edits outside the supplied list untouched");
    expect(ship?.body).toContain("never use `--autostash`");
    expect(ship?.body).toContain("When the caller supplied that account, put it in the description verbatim");
    expect(ship?.body).toContain("do not assess, edit, or verify it");
    expect(ship?.body).toContain("Use `commit + push` to the current branch's normal push target by default");
  });

  it("publishes both experiment methods as routers over declared references and one finalizer script", () => {
    const charter = bundled.get("experiment-charter");
    const finalize = bundled.get("experiment-finalize");

    expect(charter?.resources.map((resource) => resource.path)).toEqual(["references/loop-rules.md", "references/scripts.md"]);
    expect(finalize?.resources.map((resource) => resource.path)).toEqual(["finalize.sh", "references/gaming-audit.md", "references/groups-json.md"]);
    // Each package ships in the bundle of the module whose tools it runs, so it leaves with that module.
    for (const [skill, bundle] of [[charter, "experiments"], [finalize, "experiments"], [bundled.get("workflow-authoring"), "workflows-bundle"]] as const) {
      expect(skill?.source.kind === "filesystem" ? skill.source.bundle : undefined).toBe(bundle);
    }
    // The person chooses the sections to review through whatever channel the agent holds.
    expect(charter?.body).toContain("ask the person exactly one multiple-choice question");
    expect(charter?.body).not.toContain("ask_user");
    expect(bundled.get("workflow-authoring")?.body).toContain("you ask the person which one to keep");
  });

  it("ships Flywheel's own methods only in the development module, model-loadable", () => {
    const ids = ["compute-offload", "effect-lifecycle", "flywheel-design", "flywheel-uat", "ios-uat", "refactor-safety-net", "session-debugging", "skill-prompt-audit", "solid-reactivity", "tui-rendering", "typescript-bun", "vscode-uat", "webview-rendering", "webview-uat"];

    for (const id of ids) {
      const skill = development.get(id);
      expect(skill?.source.kind === "filesystem" ? skill.source.bundle : undefined, id).toBe("development");
      expect(skill?.modelInvocable, id).toBe(true);
    }

    expect(development.get("flywheel-design")?.dependencies).toEqual(["design"]);
    const design = development.get("flywheel-design")?.body;
    expect(design).toContain("## Intent");
    expect(design).toContain("`docs/product-intent/`");
    expect(design).toContain("`docs/architecture-intent/`");
    // Persisting intent gates every route, whichever ones this agent can take.
    expect(design).toContain("Persist the approved wording before any implementation route starts, or before design-only completion.");
    // The audit's example command must exist with every optional module off.
    expect(development.get("skill-prompt-audit")?.body).toContain("such as `/bug-report-triage`, return");
    const uat = development.get("flywheel-uat")
    expect(uat?.body).toContain("Credential-backed UAT is the default")
    expect(uat?.body).toContain("Clone only that profile's `auth.json` and optional `profile.json`")
    expect(uat?.body).toContain("`Send a message`")
    expect(uat?.body).toContain("45 seconds")
    expect(uat?.body).toContain("every 50 ms")
    expect(uat?.body).toContain("A pane process that exits before the marker, or a readiness timeout, is `blocked`")
    expect(uat?.body).toContain("before cleanup retain the final pane capture, available pane history, and stderr file")
    expect(uat?.body).toContain("Do not treat first paint, a title, spinner text, unrelated status copy, or a fixed sleep as readiness")
    expect(uat?.body).toContain("After readiness, use separate `type` and `submit` calls")
    expect(uat?.body).toContain("submit one bounded non-destructive prompt")
    expect(uat?.body).toContain("removes the isolated HOME and copied credentials")
    const iosUat = development.get("ios-uat")
    expect(iosUat?.body).toContain("semantic snapshot")
    expect(iosUat?.body).toContain("element ref")
    expect(iosUat?.body).toContain("parameters in the `arguments` object")
    expect(iosUat?.body).toContain("Use the `schema` action")
    expect(iosUat?.body).toContain("snapshotToken")
    expect(iosUat?.body).toContain("tap-point")
    expect(iosUat?.body).toContain("Never click the Simulator through host-window coordinates")
  });

  it("composes Flywheel design after the generic design method", () => {
    const rendered = renderSkillClosure(["flywheel-design"], developmentRevision, "Flywheel design", () => true).slice(1);

    expect(rendered).toHaveLength(2);
    expect(rendered[0]).toContain(bodyFor(development.get("design")));
    expect(rendered[1]).toContain(bodyFor(development.get("flywheel-design")));
  });

  it("points only at installed packages", () => {
    for (const skill of bundled.values()) {
      for (const related of skill.relatedIds) expect(bundled.has(related)).toBe(true);
    }
  });

  // The roster is the only discovery surface that reaches the model without a
  // tool call, so the advertisement carries every installed skill's trigger
  // line; a partial roster reads as complete and defeats scan-then-load.
  it("advertises every installed skill's trigger line", () => {
    const guidelines = createSkillTool({ treeCapabilities: () => true, availability: { skills: new Map(), availablePersonas: personas }, revision }).promptCatalog ?? "";

    for (const skill of revision.modelInvocable) {
      expect(guidelines, skill.id).toContain(`- ${skill.id}: ${skill.trigger}`);
    }
    expect(guidelines).not.toContain("more installed skills");
  });
});

describe("deterministic composition", () => {
  const dependencies = (id: string): readonly string[] => {
    const skill = development.get(id);
    if (!skill) throw new Error(`Skill ${id} is missing`);
    return skill.dependencies;
  };

  it("composes the canonical method into the packages that run it", () => {
    expect(dependencies("implementation")).toEqual(["test-driven-development", "verification"]);
    expect(dependencies("systematic-debugging")).toEqual(["root-cause-analysis", "test-driven-development", "verification"]);
    expect(dependencies("flywheel-uat")).toEqual(["uat", "late-answer-uat"]);
    expect(dependencies("webview-uat")).toEqual(["uat", "late-answer-uat"]);
    expect(dependencies("vscode-uat")).toEqual(["uat"]);
    expect(dependencies("tui-rendering")).toEqual([]);
    expect(dependencies("code-review")).toEqual(["elegance-review-principles"]);
  });

  it("delegates publication to the ship persona here and leaves the package invocable elsewhere", () => {
    const ship = bundled.get("ship");
    expect(ship?.delegate).toBe("ship");
    expect(ship?.modelInvocable).toBe(false);
    expect(revision.modelInvocable.some((skill) => skill.id === "ship")).toBe(false);
    // The cross-harness keys stay absent, so a harness without the Ship agent
    // reads an ordinary invocable skill.
    const frontmatter = readFileSync(join(REPO_ROOT, "src", "orchestration", "modules", "bash", "definitions", "skills", "ship", "SKILL.md"), "utf8").split("---")[1] ?? "";
    expect(frontmatter).not.toContain("disable-model-invocation");
    expect(frontmatter).not.toContain("user-invocable");
    const persona = personas.get("ship");
    expect(persona?.kind === "persona" && persona.requiredSkills?.includes("ship")).toBe(true);
  });

  it("routes review methods only through target-correct personas", () => {
    const codeReview = bundled.get("code-review");
    const codeAgents = codeReview?.agents ?? [];

    expect(codeReview?.modelInvocable).toBe(true);
    expect(codeReview?.body).toContain("For a review-only request, report and stop without editing.");
    expect([...codeAgents].sort()).toEqual([...personas.keys()].filter((name) => name.startsWith("reviewer-")).sort());
  });

  it("tests a shared premise and preserves inconclusive evidence in both repair methods", () => {
    for (const method of ["implementation", "systematic-debugging"]) {
      const prompt = renderSkillClosure([method], revision, method, () => true).join("\n");
      expect(prompt, method).toContain("When two or more fixes that share one premise have failed the same gate, suspect the premise, not the fixes.");
      expect(prompt, method).toContain("Write the premise down: the one sentence every failed fix assumed.");
      expect(prompt, method).toContain("Find an observation that would come out differently if the premise were false, and make it.");
      expect(prompt, method).toContain("A verdict is VERIFIED, NOT VERIFIED, or INCONCLUSIVE. Inconclusive is not a pass.");
      expect(prompt, method).toContain("Name the next check that would settle it.");
    }
  });

  it("requires proof before scaling and delegates only with the implementer grant", () => {
    const render = (implementer: boolean) => renderSkillClosure(["implementation"], revision, "Implementation",
      (term) => term === "subagent" || (term === "type:implementer" && implementer)).join("\n");
    const inline = render(false);
    const delegated = render(true);
    const dispatch = "Send separable units whose files do not overlap";

    expect(inline).toContain("Implement every unit yourself.");
    expect(inline).not.toContain(dispatch);
    expect(delegated).toContain(dispatch);
    expect(delegated).not.toContain("Implement every unit yourself.");
    for (const prompt of [inline, delegated]) {
      expect(prompt).toContain("Do the first unit by hand");
      expect(prompt).toContain("prove it by rerunning it on that unit");
      expect(prompt).toContain("Make it safe to rerun.");
      expect(prompt).toContain("Compare its output on the original input with the manual result");
    }
  });

  it("renders direct review and principle composition without target contamination", () => {
    const principleIds = [
      "elegance-review-principles",
      "performance-review-principles",
      "data-integrity-review-principles",
      "security-review-principles",
    ];
    for (const target of ["code-review", "plan-review"]) {
      const rendered = renderSkillClosure([target], revision, `Direct ${target}`, () => true);
      expect(renderedSkillIds(rendered), target).toEqual(["elegance-review-principles", target]);
    }

    for (const principle of principleIds) {
      const rendered = renderSkillClosure([principle], revision, `Direct ${principle}`, () => true);
      const prompt = rendered.join("\n\n");
      expect(renderedSkillIds(rendered), principle).toEqual([principle]);
      expect(prompt, principle).toMatch(/exactly one active (?:review )?target/i);
      expect(prompt, principle).toMatch(/if neither (?:target )?is active|if neither is active/i);
    }
  });

  it("keeps dependency ingredients reachable under their invocation policy", () => {
    // Flywheel's own methods in the development bundle depend on shipped
    // ingredients too, so the closure is walked over both.
    const ingredientIds = [...new Set([...development.values()].flatMap((entry) => entry.dependencies))].sort();
    const modelInvocableIds = new Set(developmentRevision.modelInvocable.map((skill) => skill.id));

    expect(ingredientIds).toEqual(INGREDIENT_IDS);
    for (const skillId of ingredientIds) {
      expect(modelInvocableIds.has(skillId), skillId).toBe(!COMPOSED_ONLY_IDS.includes(skillId));
      for (const composer of [...development.values()].filter((entry) => entry.dependencies.includes(skillId))) {
        expect(skillClosureIds([composer.id], developmentRevision, composer.id), `${composer.id}: ${skillId}`).toContain(skillId);
      }
    }
  });

  it("distinguishes a design rethink from a local correction", () => {
    const body = bundled.get("design")?.body
    expect(body).toContain("A text answer that rejects the approach, not a detail, returns the work to step 1")
    expect(body).toContain("When you cannot tell a correction from a rethink, ask")
  })

  it("carries a challenge that changes a decision into the design intent and reshapes published code against its existing proof", () => {
    const body = bundled.get("design")?.body
    expect(body).toContain("When a challenge from the user changes a design decision, update the checkpoint Design intent and every affected artifact before further delegation")
    expect(body).toContain("a revised explanation alone does not complete the revision")
    expect(body).toContain("treat the behavioral proof that the change already passed, its tests, probes, and measurements, as a fixed contract")
    expect(body).toContain("only after the same proof passes again")
    expect(body).toContain("A local objection, such as a name, a misplaced function, or a missing case, is an ordinary fix: verify it and publish it to the same change")
  })
});

// A persona's method is definition data: the packages its lens always needs
// compose into the dispatched prompt in declaration order, so the child spends
// no turn loading them and cannot skip one. A lens whose method is optional
// stays metadata-only and loads it with the skill tool.
describe("persona method composition", () => {
  const REQUIRED_SKILLS = {
    implementer: ["implementation"],
    "reviewer-code-quality": ["code-review-method"],
    "reviewer-code-design": ["code-review-method", "interface-design"],
    "reviewer-plan-quality": ["plan-review"],
    "reviewer-plan-design": ["plan-review", "interface-design"],
    "reviewer-code-elegance": ["code-review-method"],
    "reviewer-plan-elegance": ["plan-review"],
    "reviewer-code-performance": ["code-review-method", "performance-review-principles"],
    "reviewer-plan-performance": ["plan-review", "performance-review-principles"],
    "reviewer-code-data-integrity": ["code-review-method", "data-integrity-review-principles"],
    "reviewer-plan-data-integrity": ["plan-review", "data-integrity-review-principles"],
    "reviewer-code-security": ["code-review-method", "security-review-principles"],
    "reviewer-plan-security": ["plan-review", "security-review-principles"],
    "reviewer-uat": ["uat"],
    "reviewer-mechanism": ["mechanism-verification"],
  };

  const persona = (name: string): Extract<AgentDefinition, { kind: "persona" }> => {
    const found = personas.get(name);
    if (!found || found.kind !== "persona") throw new Error(`persona not loaded: ${name}`);
    return found;
  };

  const composed = new Map(Object.keys(REQUIRED_SKILLS).map((name) =>
    [name, renderSkillClosure(persona(name).requiredSkills, revision, name, () => true)] as const));

  it("composes exactly each persona's declared methods and mandatory review principles", () => {
    for (const [name, ids] of Object.entries(REQUIRED_SKILLS)) {
      const required = persona(name).requiredSkills;
      expect(required, name).toEqual(ids);
      const rendered = composed.get(name) ?? [];
      const dependencies = name.startsWith("reviewer-code-") || name.startsWith("reviewer-plan-")
        ? ["elegance-review-principles"]
        : name === "implementer" ? ["test-driven-development", "verification"] : [];
      expect(renderedSkillIds(rendered), name).toEqual([...dependencies, ...ids]);
    }
  });

  it("composes a principle shared by the orchestrator and reviewer only once", () => {
    const roots = [...(bundled.get("code-review")?.dependencies ?? []), ...(persona("reviewer-code-elegance").requiredSkills ?? [])];
    expect(renderedSkillIds(renderSkillClosure(roots, revision, "Review", () => true))).toEqual(["elegance-review-principles", "code-review-method"]);
  });

  it("carries no package body and no manual load of a declared method", () => {
    for (const [name, definition] of personas) {
      if (definition.kind !== "persona") continue;
      for (const skill of bundled.values()) {
        expect(definition.systemPrompt).not.toContain(skill.body.slice(0, 200));
      }
      for (const id of definition.requiredSkills ?? []) {
        expect(definition.systemPrompt, `${name} loads ${id} manually`).not.toContain(`\`${id}\``);
      }
    }
  });

  it("keeps advisor and explorer dependency-free", () => {
    expect(persona("advisor").requiredSkills).toBeUndefined();
    expect(persona("explorer").requiredSkills).toBeUndefined();
  });

  it("lists only the declared methods an agent may load on its own", () => {
    const roster = new Set(revision.modelInvocable.map((skill) => skill.id));

    const ids = new Set([...COMPOSED_ONLY_IDS, ...Object.values(REQUIRED_SKILLS).flat()]);
    for (const id of ids) expect(roster.has(id), id).toBe(!COMPOSED_ONLY_IDS.includes(id));
  });

  // Reviewers lead a structural Failure with a catalog name and synthesizers
  // route on it, so the catalog has one home that every review closure renders
  // exactly once.
  it("carries the structural-defect catalog once through every review closure", () => {
    const catalog = bundled.get("elegance-review-principles")?.body ?? "";
    const names = [
      "Single Source of Truth", "Depth over Indirection", "Narrow Interfaces, Deep Modules", "One-Direction Data Flow", "Dead Code Is Debt",
      "God Class", "Shallow Wrapper", "Forwarding Chain", "Parallel State", "Speculative Code", "Config Soup", "Stubborn Duplication",
      "Manual Sync", "Bidirectional Coupling", "Cascade Mutation", "Leaky Event",
      "Premature Abstraction", "Leaky Interface", "Comments-as-Apology", "Indirection Tax", "Concrete Dependency",
    ];
    for (const name of names) {
      expect(catalog, name).toMatch(new RegExp(`^\\| \\*\\*${name}\\*\\* \\| [^|]+ \\| [^|]+ \\|$`, "m"));
    }

    const closures = [
      ["code-review", renderSkillClosure(["code-review"], revision, "code-review", () => true)],
      ...[...composed].filter(([name]) => name.startsWith("reviewer-code-") || name.startsWith("reviewer-plan-")),
    ] as const;
    for (const [label, rendered] of closures) {
      const text = rendered.join("\n");
      for (const name of names) expect(text.split(`**${name}**`).length - 1, `${label}: ${name}`).toBe(1);
    }
  });

  it("never gives individual code reviewers parent dispatch or fix instructions", () => {
    for (const [name, rendered] of composed) {
      if (!name.startsWith("reviewer-code-")) continue;
      const prompt = rendered.join("\n");
      expect(prompt, name).toContain("Do not dispatch reviewers");
      expect(prompt, name).not.toContain("## Select the reviewer set");
      expect(prompt, name).not.toContain("resume that task after the review result");
    }
  });
});
