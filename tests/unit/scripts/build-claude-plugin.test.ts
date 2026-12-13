/** The Claude plugin carries Flywheel's own prompts into another agent host. Its text must name only what that host
 *  offers, under the names the host lists, its manifest must carry the release version (the host installs an update
 *  only when the version changes), and its zip must be the same bytes on every build, because the marketplace pins
 *  the zip's digest. */

import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseFrontmatter } from "../../../src/infra/parsing/yaml/frontmatter.js";
import { SHIPPED_MODULES } from "../../../scripts/shipped-modules.js";
import { createToolRegistry } from "../../../src/orchestration/agent-runtime/tools/dispatch/tool-catalog.js";
import { buildClaudePlugin, writePluginDirectory } from "../../../scripts/build-claude-plugin.js";
import { NATIVE_TOOLS } from "../../../scripts/claude-plugin-host.js";
import { zipArchive } from "../../../scripts/zip-archive.js";
import { temporaryDirectories } from "../../helpers/directories.js";

const plugin = buildClaudePlugin("9.8.7", "Plugin Author");
const temporary = temporaryDirectories();
/** The maintainer's harness-name checker. A contributor checkout has no private folder, and then the check skips. */
const HARNESS_NAMES = join(import.meta.dir, "..", "..", "..", "private", "scripts", "check-harness-names.ts");

function document(path: string) {
  const text = plugin.files.get(path);
  if (text === undefined) throw new Error(`The plugin has no ${path}`);
  const parsed = parseFrontmatter(text);
  if (parsed === null) throw new Error(`${path} has no frontmatter`);
  return { frontmatter: parsed.frontmatter, body: parsed.body.trim() };
}

/** Every skill and agent that the plugin ships, by its bare name. */
const pluginNames = [...plugin.files.keys()].flatMap((path) => /^(?:skills\/([^/]+)\/SKILL|agents\/([^/]+))\.md$/.exec(path)?.slice(1).filter((name) => name !== undefined) ?? []);

describe("Claude plugin export", () => {
  test("the manifest carries the release version and tells the person how to make Flywheel's chat agent the main agent", () => {
    expect(JSON.parse(plugin.files.get(".claude-plugin/plugin.json") ?? "")).toMatchObject({ name: "flywheel", version: "9.8.7", author: { name: "Plugin Author" } });
    expect(JSON.parse(plugin.files.get(".claude-plugin/plugin.json") ?? "").description).toContain("`claude --agent flywheel:flywheel`");
    // The host deprecates a plugin's own `agent` setting and warns on every session that the plugin sets.
    expect(plugin.files.has("settings.json")).toBe(false);
  });

  test("the main agent is the chat body for the host plus the engineering doctrine, with every host tool", () => {
    const { frontmatter, body } = document("agents/flywheel.md");
    expect(Object.keys(frontmatter).sort()).toEqual(["description", "name"]);
    expect(body).toStartWith("You are Flywheel's chat agent.");
    expect(body).toContain("The host compacts the earlier conversation into a summary");
    expect(body).toContain("# Working method");
    expect(body).toContain("Call `AskUserQuestion` only after the discussion settles");
    expect(body).toContain("load the `flywheel:design` skill");
    expect(body).toContain("load the `flywheel:code-review` skill");
    expect(body).toContain("ELEGANCE:");
    for (const flywheelOnly of ["AGENTS.md", "memory", "session notes", "system turns", "# Working in Flywheel"]) expect(body).not.toContain(flywheelOnly);
  });

  test("a persona agent gets the host tools for its Flywheel tools, its role's model, and its required skills", () => {
    expect(document("agents/advisor.md").frontmatter).toMatchObject({ tools: "Bash, Read", model: "claude-fable-5-2" });
    expect(document("agents/explorer.md").frontmatter).toMatchObject({ tools: "Bash, Read, WebSearch, WebFetch, Skill", model: "haiku" });
    expect(document("agents/reviewer-plan-design.md").frontmatter).toMatchObject({ model: "claude-fable-5-2", skills: ["plan-review", "interface-design"] });
    expect(document("agents/implementer.md").body).toContain("Follow established local patterns");
    expect(document("agents/implementer.md").body).not.toMatch(/message_session|handoff/);
  });

  test("the main agent names no workflow, because the host runs none", () => {
    expect(document("agents/flywheel.md").body).not.toMatch(/workflow/i);
  });

  test("a skill carries its composed skills and shared references, and names the plugin agents it dispatches", () => {
    const { frontmatter, body } = document("skills/code-review/SKILL.md");
    expect(frontmatter).toEqual({ name: "code-review", description: "Review completed code over 1,500 changed lines, or a plan, with right-sized specialist agents." });
    expect(body).toContain("# Skill: elegance-review-principles");
    expect(body).toContain("multiple `Agent` calls in one parent turn");
    expect(body).toContain("`flywheel:reviewer-code-quality`");
  });

  test("a dispatched agent receives the approved intent in its prompt, because the host carries nothing else to it", () => {
    expect(document("skills/design/SKILL.md").body).toContain("give each agent that implements or reviews the work the approved intent and decisions verbatim");
    expect(document("skills/code-review/SKILL.md").body).toContain("- Design intent (fixed): [the approved Design intent and the user's dated decisions, verbatim]");
    for (const [path, text] of plugin.files) expect({ path, checkpoint: /checkpoint|runtime carries/.test(text) }).toEqual({ path, checkpoint: false });
  });

  test("a unit that needs Flywheel's runtime, a tool the host lacks, or a unit left out is left out, with its reason", () => {
    expect(plugin.exclusions).toContainEqual({ kind: "skill", id: "ship", reason: "it is the method of Flywheel's publication delegate" });
    // The methods of a module bundle never reach the plugin.
    for (const id of ["workflow-authoring", "experiment-charter", "experiment-finalize", "worktree-lifecycle", "ship"]) expect(plugin.files.has(`skills/${id}/SKILL.md`)).toBe(false);
    expect(plugin.files.has("agents/ship.md")).toBe(false);
    expect(plugin.exclusions.map(({ kind, id }) => `${kind}:${id}`).toSorted()).toEqual(["agent:ship", "skill:ship"]);
  });

  test("exported text renders its capability markers for the host, which dispatches agents and runs no workflow file", () => {
    for (const [path, text] of plugin.files) expect({ path, markers: /\{\{if:|\{\{else\}\}|\{\{end\}\}/.test(text) }).toEqual({ path, markers: false });
    const design = document("skills/design/SKILL.md").body;
    expect(design).toContain("   - inline;\n   - an agent dispatched with `Agent`;\n");
    expect(design).not.toMatch(/workflow file/);
  });

  test("exported text names each plugin skill and agent by its plugin name, and no unit that is left out", () => {
    const leftOut = plugin.exclusions.map(({ id }) => id);
    for (const [path, text] of plugin.files) {
      for (const name of [...pluginNames, ...leftOut]) expect({ path, bare: text.includes(`\`${name}\``) }).toEqual({ path, bare: false });
    }
  });

  test("no exported text names a Flywheel tool that the host does not offer under that name", () => {
    const flywheelOnly = [...createToolRegistry(SHIPPED_MODULES).values()].map(({ tool }) => tool).filter((name) => !NATIVE_TOOLS.has(name));
    for (const [path, text] of plugin.files) {
      for (const name of NATIVE_TOOLS.keys()) expect({ path, name, named: text.includes(`\`${name}\``) }).toEqual({ path, name, named: false });
      for (const name of flywheelOnly) {
        const named = text.includes(`\`${name}\``) || (name.includes("_") && new RegExp(`\\b${name}\\b`).test(text));
        expect({ path, name, named }).toEqual({ path, name, named: false });
      }
    }
  });

  test.skipIf(!existsSync(HARNESS_NAMES))("no exported text names another agent harness", async () => {
    const { findHarnessNames } = await import(HARNESS_NAMES);
    const dir = temporary("flywheel-claude-plugin-names-");
    writePluginDirectory(plugin, dir);
    // The checker exempts the paths that the notices cite; the plugin cites none, so every file is checked.
    writeFileSync(join(dir, "THIRD-PARTY-NOTICES.md"), "");
    expect(findHarnessNames(dir, [...plugin.files.keys()])).toEqual([]);
  });

  test("the zip is the same bytes on every build", () => {
    const digest = (): string => createHash("sha256").update(zipArchive(buildClaudePlugin("9.8.7", "Plugin Author").files)).digest("hex");
    expect(digest()).toBe(digest());
  });
});
