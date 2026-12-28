/** Repository gate over the bundled skill corpus.
 *
 *  Bundled packages are never written through the skill store, so the body
 *  budget's write-time gate cannot reach them, and their bodies are paid on
 *  every load of the most-loaded packages in the catalog. `flywheel skills
 *  doctor --all` reports the same findings, but nothing holds them; this gate
 *  is what holds them.
 *
 *  Two views, one per build. The shipped view is what a release loads: the
 *  agent methods under `src/agent-skills/` and the bundles of the shipped
 *  modules, so a shipped package that points at a development-module skill is
 *  reported as pointing at an uninstalled one, which is what a user would find.
 *  The source view adds the development catalog's bundles and inspects the
 *  packages they carry.
 *
 *  Capability markers (`{{if:}}`, ARCH-CONTEXT-033) are checked once, against
 *  everything the source catalog installs: every bundled body after its
 *  `{{ref:}}` expansion, every shared reference, every bundled persona, and
 *  every bundled agent asset and every resource of a bundled package must
 *  balance and name only known terms. */

import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { bundledAgentAsset, type AgentAssetName } from "../src/infra/definitions/agent-assets/system-prompt.js";
import { renderCapabilityText, SECTION_TERM } from "../src/infra/definitions/capability-text.js";
import { errorMessage } from "../src/infra/diagnostics/error-message.js";
import { inspectSkillLibrary } from "../src/workflows/skills/skill-health.js";
import { loadSkillReferences, resolveSkillBody } from "../src/workflows/skills/skill-references.js";
import { BUNDLED_REFERENCE_DIR } from "../src/workflows/skills/skill-source-inventory.js";
import type { SkillDefinition } from "../src/workflows/skills/skill-schema.js";
import { createProjectDefinitionRegistry, type ProjectDefinitionRegistry } from "../src/workflows/definitions/definition-registry.js";
import type { DefinitionBundle } from "../src/workflows/definitions/loader.js";

import { DEVELOPMENT_MODULES } from "../src/orchestration/development-modules.js";
import { installedDefinitionBundles, installModuleCatalog } from "../src/orchestration/module-contract/module-catalog.js";
import { composeFirstPartyModules } from "../src/orchestration/module-contract/module-composition.js";
// The credential provider registry publishes its half of the catalog when it loads.
import "../src/orchestration/credential-provider-modules.js";
import { SHIPPED_OTHER_MODULES } from "../src/orchestration/modules.js";
import { SHIPPED_MODULES } from "./shipped-modules.js";
import { installedPersonaToolEntries } from "../src/orchestration/agent-runtime/tools/dispatch/tool-catalog.js";
import { LAUNCHED_AGENT_TERM, UNATTENDED_CHAT_TERM } from "../src/orchestration/agent-runtime/request/prompt/system-prompt.js";
import { agentTypeOf } from "../src/orchestration/config/policy/definition-availability.js";
import { parentRoleId } from "../src/orchestration/config/roles.js";
import { KERNEL_PROMPT_SECTIONS } from "../src/protocol/settings/prompt-sections.js";
import { projectStateDir, type ProjectStateDir } from "../src/infra/platform/files/project-state-directory.js";

interface CheckDirectories {
  readonly projectRoot: string;
  readonly stateDir: ProjectStateDir;
  readonly userDataRoot: string;
  readonly accountHome: string;
}

/** The canonical directory of a package from one of `roots`, or undefined for a package from anywhere else. */
function bundledDir(skill: SkillDefinition | undefined, roots: readonly string[]): string | undefined {
  if (skill?.source.kind !== "filesystem") return undefined;
  const dir = realpathSync(skill.source.canonicalDir);
  return roots.some((root) => dir.startsWith(`${realpathSync(root)}${sep}`)) ? dir : undefined;
}

function brokenFindings(registry: ProjectDefinitionRegistry, directories: CheckDirectories, roots: readonly string[]): readonly string[] {
  const revision = registry.skills();
  return inspectSkillLibrary({ revision, directories, includeUnowned: true })
    .filter((finding) => finding.severity === "broken" && bundledDir(revision.skills.get(finding.skill), roots) !== undefined)
    .map((finding) => `bundled-skill: ${finding.skill}: ${finding.detail}`);
}

const IF_MARKER = /^\{\{if:([^}]*)\}\}$/u;

/** Why one text's capability markers would not render: an unbalanced marker, or a term no installed tool, skill,
 *  or persona answers. A tool term is a tool that a module contributes; kernel tools are always present, so they are
 *  never terms (ARCH-STRUCTURE-032). */
function markerFindings(subject: string, text: string, known: (term: string) => boolean): readonly string[] {
  try {
    renderCapabilityText(text, () => false);
  } catch (error) {
    return [`${subject}: ${errorMessage(error)}`];
  }
  // Rendering stops at the first term of an alternative that fails, so the terms are read from every marker line.
  const terms = text.split("\n").flatMap((line) => IF_MARKER.exec(line.trim())?.[1]?.split(/[|&]/u).map((term) => term.trim().replace(/^!/u, "")) ?? []);
  return [...new Set(terms)].filter((term) => !known(term)).map((term) => `${subject}: capability marker names unknown term "${term}"`);
}

/** Whether `term` names a tool that an installed module contributes, a skill or persona of `registry`, the agent
 *  type of one of its personas or the parent role that covers it, or a section that the kernel states. Bundled text
 *  belongs to no section of a module: a module names its own in its prompt fragments. */
export function knownCapabilityTerm(registry: ProjectDefinitionRegistry): (term: string) => boolean {
  const skills = registry.skills().skills;
  const personas = registry.personas();
  const types = new Set([...personas.values()].flatMap((persona) => {
    const type = agentTypeOf(persona);
    const parent = parentRoleId(type);
    return parent === undefined ? [type] : [type, parent];
  }));
  const tools = new Set(composeFirstPartyModules().contributions.flatMap((contribution) => contribution.domain === "tools" ? [contribution.value.name] : []));
  const sections = new Set(KERNEL_PROMPT_SECTIONS.map(({ id }) => id));
  return (term) => {
    if (term.startsWith("skill:")) return skills.has(term.slice("skill:".length));
    if (term.startsWith("persona:")) return personas.has(term.slice("persona:".length));
    if (term.startsWith("type:")) return types.has(term.slice("type:".length));
    if (term.startsWith(SECTION_TERM)) return sections.has(term.slice(SECTION_TERM.length));
    return tools.has(term);
  };
}

/** Each bundled agent asset, with the purpose term that only its own render answers. */
const AGENT_ASSETS: readonly (readonly [AgentAssetName, string])[] = [["system-prompt.md", UNATTENDED_CHAT_TERM], ["engineering-doctrine.md", LAUNCHED_AGENT_TERM]];

/** The marker findings of each bundled agent asset, whose text `asset` supplies. The system prompt renders each
 *  asset for its reader's check, so a misspelled term drops its passage and an unbalanced block fails assembly. */
export function agentAssetMarkerFindings(known: (term: string) => boolean, asset: (name: AgentAssetName) => string = bundledAgentAsset): readonly string[] {
  return AGENT_ASSETS.flatMap(([name, purposeTerm]) => markerFindings(`bundled-agent-asset: ${name}`, asset(name), (term) => term === purposeTerm || known(term)));
}

function capabilityMarkerFindings(registry: ProjectDefinitionRegistry, roots: readonly string[]): readonly string[] {
  const revision = registry.skills();
  const known = knownCapabilityTerm(registry);
  const findings: string[] = [...agentAssetMarkerFindings(known)];
  for (const skill of revision.skills.values()) {
    const dir = bundledDir(skill, roots);
    if (dir === undefined) continue;
    findings.push(...markerFindings(`bundled-skill: ${skill.id}`, resolveSkillBody(skill), known));
    if (skill.section !== undefined && !known(`${SECTION_TERM}${skill.section}`)) findings.push(`bundled-skill: ${skill.id}: frontmatter names unknown section "${skill.section}"`);
    for (const resource of skill.resources) findings.push(...markerFindings(`bundled-skill: ${skill.id}: resource ${resource.path}`, readFileSync(join(dir, resource.path), "utf8"), known));
  }
  for (const [name, text] of loadSkillReferences(BUNDLED_REFERENCE_DIR)) findings.push(...markerFindings(`bundled-reference: ${name}`, text, known));
  for (const persona of registry.personas().values()) {
    if (persona.kind === "persona") findings.push(...markerFindings(`bundled-persona: ${persona.name}`, persona.systemPrompt, known));
  }
  return findings;
}

function registryWith(directories: CheckDirectories, bundles: readonly DefinitionBundle[]): ProjectDefinitionRegistry {
  return createProjectDefinitionRegistry({ ...directories, skillRoots: [], bundles, personaToolEntries: installedPersonaToolEntries() });
}

if (import.meta.main) {
  const repoRoot = fileURLToPath(new URL("..", import.meta.url));
  // State roots the check does not read: a scratch dir keeps the user's real
  // ~/.flywheel and ~/.agents libraries out of a repository gate.
  const scratch = mkdtempSync(join(tmpdir(), "flywheel-bundled-skills-"));
  const directories = { projectRoot: repoRoot, stateDir: projectStateDir(repoRoot), userDataRoot: scratch, accountHome: scratch };
  // Persona tool entries name the benchmark tool in a source run, so the catalog
  // is the source one for both views; only the bundles differ.
  installModuleCatalog({ otherModules: () => [...SHIPPED_OTHER_MODULES, ...DEVELOPMENT_MODULES] });
  const shippedBundles = installedDefinitionBundles(SHIPPED_MODULES);
  const developmentBundles = installedDefinitionBundles(DEVELOPMENT_MODULES);
  let failed = false;
  try {
    const skillRoots = (bundles: readonly DefinitionBundle[]): readonly string[] => bundles.map((bundle) => join(bundle.root, "skills"));
    const shippedRoots = [join(repoRoot, "src", "agent-skills"), ...skillRoots(shippedBundles)];
    const developmentRoots = skillRoots(developmentBundles);
    const source = registryWith(directories, [...shippedBundles, ...developmentBundles]);
    const findings = [
      ...brokenFindings(registryWith(directories, shippedBundles), directories, shippedRoots),
      ...brokenFindings(source, directories, developmentRoots),
      ...capabilityMarkerFindings(source, [...shippedRoots, ...developmentRoots]),
    ];
    for (const finding of findings) {
      failed = true;
      console.log(finding);
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  process.exit(failed ? 1 : 0);
}
