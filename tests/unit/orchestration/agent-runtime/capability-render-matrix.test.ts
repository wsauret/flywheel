import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { AGENT_TYPE_PHRASES, capabilityMentions, IMPLIED_CAPABILITIES, realCapabilityVocabulary, unmetNeeds } from "../../../../scripts/capability-terms.js";
import { planPromptRequest, plannedCapabilities, promptParts, type PlannedRequest, type PromptAssembly } from "../../../../scripts/prompt-assembly.js";
import { renderSessionNotesAutoCompactFallback } from "../../../../src/infra/definitions/agent-assets/session-notes.js";
import { loadEngineeringDoctrine, loadSystemPrompt } from "../../../../src/infra/definitions/agent-assets/system-prompt.js";
import type { CapabilityCheck } from "../../../../src/infra/definitions/capability-text.js";
import { composeModuleRuntimes } from "../../../../src/infra/definitions/modules/module-runtime.js";
import { createDefinitionAvailability, type DefinitionAvailabilitySnapshot } from "../../../../src/orchestration/config/policy/definition-availability.js";
import { agentCapabilityCheck } from "../../../../src/orchestration/agent-runtime/request/prompt/capability-checks.js";
import { createCapabilityNarrowing } from "../../../../src/orchestration/agent-runtime/request/prompt/capability-narrowing.js";
import { createAgentLoopInputWaiter } from "../../../../src/orchestration/agent-runtime/loop/agent-loop-input-consumer.js";
import { ChatTurnMailbox } from "../../../../src/orchestration/chat/turn-mailbox.js";
import { enforceTurnBudget, limitOutput } from "../../../../src/orchestration/agent-runtime/tools/results/truncation.js";
import { createBudgetNudge } from "../../../../src/orchestration/agent-runtime/loop/nudges/budget-nudge.js";
import { createPendingWorkNudge } from "../../../../src/orchestration/agent-runtime/loop/nudges/pending-work-nudge.js";
import { availableToolNames } from "../../../../src/orchestration/agent-runtime/request/prompt/persona-tool-rules.js";
import { captureRuntimeConfigRequest } from "../../../../src/orchestration/config/request-config.js";
import { interceptBashCommand } from "../../../../src/orchestration/agent-runtime/tools/bash/policy/bash-command-policy.js";
import type { AgentPurpose } from "../../../../src/orchestration/agent-runtime/types.js";
import type { RuntimeTool, RuntimeToolInput } from "../../../../src/orchestration/agent-runtime/tools/types.js";
import { loadConfig } from "../../../../src/orchestration/config/loader.js";
import { decodeModuleState, workflowsModeOf } from "../../../../src/orchestration/config/module-descriptor.js";
import { DEVELOPMENT_MODULES } from "../../../../src/orchestration/development-modules.js";
import { installedDefinitionBundles, effectiveModuleIds, type FirstPartyModuleComposition } from "../../../../src/orchestration/module-contract/module-catalog.js";
import { composeFirstPartyModules } from "../../../../src/orchestration/module-contract/module-composition.js";
import { SHIPPED_MODULES } from "../../../../scripts/shipped-modules.js";
import { reviewInstruction } from "../../../../src/orchestration/modules/learning/review/learning-review-prompts.js";
import { SUBAGENT_HANDOFF_SCHEMA } from "../../../../src/orchestration/modules/subagents/execution/prompts.js";
import { installedPersonaToolEntries } from "../../../../src/orchestration/agent-runtime/tools/dispatch/tool-catalog.js";
import type { ModuleId } from "../../../../src/protocol/runtime/module-ids.js";
import { personaInstructions } from "../../../../src/workflows/agents/persona-instructions.js";
import { grantedSubagentTypes, personaToolNames } from "../../../../src/workflows/agents/subagent-reachability.js";
import { createProjectDefinitionRegistry } from "../../../../src/workflows/definitions/definition-registry.js";
import { compileOutput } from "../../../../src/workflows/output-contract/compile.js";
import { offeredSkillResources, readSkillResource } from "../../../../src/workflows/skills/skill-context.js";
import { renderSkillContext, renderSkillResourceWindow } from "../../../../src/workflows/skills/skill-render.js";
import type { SkillDefinition } from "../../../../src/workflows/skills/skill-schema.js";
import { environmentFacts, createModelReminders } from "../../../../src/orchestration/agent-runtime/llm/history/runtime-reminders.js";
import type { SessionIdentity } from "../../../../src/orchestration/session/control/messaging/session-messaging.js";
import { unusedSessionMessaging } from "../../../helpers/child-session-control.js";
import { makeContext } from "./tools/_fixtures.js";
import { resetOpening } from "./context/_loop-fixtures.js";
import { projectStateDir } from "../../../../src/infra/platform/files/project-state-directory.js";
import { projectFolders } from "../../../helpers/directories.js";

// The render matrix of capability-aware prompt text (ARCH-CONTEXT-033). For each module configuration it renders
// every surface that an agent reads, through the production assembly that the prompt dump uses, with a stand-in host
// for every module whose tool needs one, and checks it with the vocabulary of the capability-term lint: no text names
// a capability that is off. A second check reads the words that imply a need without naming its capability, such as
// "after each publication" without a shell (`IMPLIED_CAPABILITIES`). A need that no listed word states, such as a
// sentence that asks for a background launch in other words, stays invisible here; the owner tests pin the known ones.

const REPO_ROOT = resolve(import.meta.dir, "../../../..");
const CATALOG = [...SHIPPED_MODULES, ...DEVELOPMENT_MODULES];
const ALL_IDS: readonly ModuleId[] = CATALOG.map((module) => module.id);
const vocabulary = await realCapabilityVocabulary(REPO_ROOT, CATALOG);
const terms = new Map(vocabulary.modules.map((module) => [module.id, module]));
/** The optional modules whose capability model text can name. */
const NAMED = vocabulary.modules.filter((module) => module.tools.length > 0 || module.skills.length > 0 || module.phrases.length > 0);

const root = mkdtempSync(join(tmpdir(), "flywheel-render-matrix-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
writeFileSync(join(root, "image.bin"), Buffer.from([0, 1, 2, 0, 255, 0, 3]));
/** A linked Git worktree by its files alone, where the opening reminder adds its worktree guidance. */
const linkedWorktree = join(root, "linked");
const worktreeGitDirectory = join(root, "main", ".git", "worktrees", "linked");
mkdirSync(linkedWorktree);
mkdirSync(worktreeGitDirectory, { recursive: true });
writeFileSync(join(linkedWorktree, ".git"), `gitdir: ${worktreeGitDirectory}\n`);
writeFileSync(join(worktreeGitDirectory, "commondir"), "../..\n");

// Bundled definitions only, and no user or project package. The request plans over the definitions of this test
// realm's installed catalog, whose requirements the kernel resolves; skill loads and persona bodies render from the
// definitions of the whole catalog, development included, whose requirements resolve against that catalog.
const bundledRegistry = (bundles: ReturnType<typeof installedDefinitionBundles>) => createProjectDefinitionRegistry({ ...projectFolders(root), userDataRoot: root, accountHome: root, skillRoots: [], bundles, personaToolEntries: installedPersonaToolEntries() });
const definitions = bundledRegistry(installedDefinitionBundles()).captureRevision();
const catalogRegistry = bundledRegistry(installedDefinitionBundles(CATALOG));
const catalogDefinitions = catalogRegistry.captureRevision();
const catalogAvailabilities = new Map<string, DefinitionAvailabilitySnapshot>();
/** The availability of the whole catalog's definitions under `live` and the agent types `disabledTypes` turns off. */
async function catalogAvailability(live: FirstPartyModuleComposition, disabledTypes: readonly string[]): Promise<DefinitionAvailabilitySnapshot> {
  const capabilities = ALL_IDS.filter((id) => live.enabledModuleIds.includes(id));
  const key = JSON.stringify([capabilities, disabledTypes]);
  const held = catalogAvailabilities.get(key);
  if (held) return held;
  const state = { ...decodeModuleState(""), capabilities };
  const snapshot = (await createDefinitionAvailability({ definitions: catalogRegistry, modules: CATALOG, capabilities: { state: () => state }, agentTypes: { disabled: () => disabledTypes } })).snapshot();
  catalogAvailabilities.set(key, snapshot);
  return snapshot;
}
const loaded = loadConfig(undefined, {}, root);
const runtimeConfig = captureRuntimeConfigRequest({ revision: 0, config: loaded.config, warnings: loaded.warnings, diagnostics: loaded.diagnostics, sourceIdentity: "render-matrix", status: { kind: "missing" } }, "default");
const sources = {
  corePrompt: loadSystemPrompt({ stateDir: projectStateDir(root), userDataRoot: root }),
  engineeringDoctrine: loadEngineeringDoctrine({ stateDir: projectStateDir(root), userDataRoot: root }),
  agentsMd: undefined,
  memory: () => "",
};

/** The runtime configuration with `disabledTypes` in `[subagents] disabled_types`. */
const configWithTypes = (disabledTypes: readonly string[]) => disabledTypes.length === 0 ? runtimeConfig : { ...runtimeConfig, moduleSections: { ...runtimeConfig.moduleSections, subagents: { disabled_types: disabledTypes } } };

const CHAT: AgentPurpose = { kind: "interactive-chat" };
const UNATTENDED_CHAT: AgentPurpose = { kind: "unattended-chat" };
const SUBAGENT: AgentPurpose = { kind: "subagent", renderAs: "subagent", parentToolUseId: "matrix" };
/** A general subagent, which renders as a chat. */
const GENERAL_SUBAGENT: AgentPurpose = { kind: "subagent", renderAs: "chat", parentToolUseId: "matrix" };
const WORKFLOW_AGENT: AgentPurpose = { kind: "workflow-agent", briefScope: { briefId: "matrix" }, workflowAttemptId: "matrix" };
/** One serving model per interaction profile: the default body with the edit tool, a Claude 5 chat body, and the
 *  apply_patch edit contract. */
const PROFILES: readonly PromptAssembly["servingModel"][] = [
  { model: "matrix-model", modelFamily: "anthropic" },
  { model: "claude-opus-5.5", modelFamily: "anthropic" },
  { model: "gpt-6-luna", modelFamily: "openai" },
];

/** Who each reader is, as its session messaging reports it. */
function identityOf(purpose: AgentPurpose): SessionIdentity {
  if (purpose.kind === "interactive-chat" || purpose.kind === "unattended-chat") return { sessionId: "chat", conversationId: "chat", kind: "chat", rootSessionId: "chat" };
  const child = { sessionId: "child", conversationId: "child", parent: { sessionId: "chat", name: "Matrix" }, rootSessionId: "chat" };
  return purpose.kind === "workflow-agent"
    ? { ...child, kind: "workflow-agent", workflowMembership: { kind: "attempt", workflowId: "matrix", attemptId: "matrix" } }
    : { ...child, kind: "subagent" };
}

const selections = new Map<string, FirstPartyModuleComposition>();
/** The selection with `off` turned off, and every module that needs one of them (PI-CAP-018); one composition per
 *  configuration, so the tree checks that memoize on it are shared. */
function selection(off: readonly string[]): FirstPartyModuleComposition {
  const effective = new Set<string>(effectiveModuleIds(ALL_IDS.filter((id) => !off.includes(id)), CATALOG));
  const disabled = ALL_IDS.filter((id) => !effective.has(id));
  const key = disabled.join(",");
  const held = selections.get(key) ?? composeFirstPartyModules(CATALOG, disabled);
  selections.set(key, held);
  return held;
}

/** One rendered text, and whether it is text that every agent of the chat tree shares. */
interface Rendered {
  readonly surface: string;
  readonly text: string;
  readonly shared: boolean;
}

interface Render {
  readonly rendered: readonly Rendered[];
  readonly planned: PlannedRequest;
}

// Bundled files are fixed for this catalog. Reuse a render only when the new reader agrees on every term
// the real body, header, and resource renderers consulted, including terms that hid a resource.
const skillVariants = new Map<SkillDefinition, { answers: [string, boolean][]; entries: Rendered[] }[]>();
function skillSurfaces(skill: SkillDefinition, reader: CapabilityCheck): readonly Rendered[] {
  const variants = skillVariants.get(skill) ?? [];
  const match = variants.find(({ answers }) => answers.every(([term, answer]) => reader(term) === answer));
  if (match) return match.entries;

  const answers = new Map<string, boolean>();
  const check: CapabilityCheck = (term) => {
    const answer = reader(term);
    answers.set(term, answer);
    return answer;
  };
  const entries = [{ surface: `skill load ${skill.id}`, text: renderSkillContext(skill, check), shared: false }];
  for (const resource of offeredSkillResources(skill, check)) {
    const window = readSkillResource(skill, resource.path, 0, Number.MAX_SAFE_INTEGER, check);
    entries.push({ surface: `skill resource ${skill.id}/${resource.path}`, text: renderSkillResourceWindow(skill, resource.path, window, 0), shared: false });
  }
  variants.push({ answers: [...answers], entries });
  skillVariants.set(skill, variants);
  return entries;
}

/** Every surface that one request of `purpose` renders under `capture`, with `live` as the agent's own selection.
 *  Workflows is Off exactly while its module is off (`workflowsModeOf`); `ask` selects Ask while it is on. */
async function render(capture: FirstPartyModuleComposition, live: FirstPartyModuleComposition, purpose: AgentPurpose, servingModel = PROFILES[0]!, ask = false, disabledTypes: readonly string[] = []): Promise<Render> {
  const workflowsMode = workflowsModeOf(ALL_IDS.filter((id) => live.enabledModuleIds.includes(id)), ask);
  const assembly: PromptAssembly = { projectRoot: root, userDataRoot: root, accountHome: root, scratchDir: join(root, "session", "scratch"), definitions, runtimeConfig: configWithTypes(disabledTypes), capture, live, workflowsMode, servingModel, hosts: true };
  const chat = purpose.kind === "interactive-chat";
  const planned = await planPromptRequest(assembly, { personas: definitions.personas, purpose, askUser: chat, sessions: unusedSessionMessaging(), ...(chat ? {} : { handoffSchema: { schema: SUBAGENT_HANDOFF_SCHEMA } }) });
  if (chat) planned.tools.delete("handoff");
  const has: CapabilityCheck = plannedCapabilities(planned);
  const usableIdentities = [...planned.usable].filter((name) => planned.tools.has(name)).map((name) => planned.registrationIdentities.get(name) ?? name);
  const availability = await catalogAvailability(live, disabledTypes);
  const reader: CapabilityCheck = agentCapabilityCheck(new Set(usableIdentities), availability, planned.kernel.allowedSubagentTypes);
  const rendered: Rendered[] = [];
  const shared = (surface: string, text: string | undefined): void => { if (text) rendered.push({ surface, text, shared: true }); };
  const own = (surface: string, text: string | undefined): void => { if (text) rendered.push({ surface, text, shared: false }); };

  for (const [name, tool] of planned.tools) {
    shared(`tool ${name} name`, `\`${name}\``);
    shared(`tool ${name} description`, tool.description);
    shared(`tool ${name} guidelines`, [...tool.promptGuidelines ?? [], ...tool.livePromptGuidelines?.() ?? []].join("\n"));
    shared(`tool ${name} examples`, tool.promptExamples);
    shared(`tool ${name} schema`, JSON.stringify(tool.inputSchema));
  }
  for (const [name, tool] of planned.eligibleTools) {
    if (!planned.tools.has(name)) shared(`code catalog ${name}`, `${name}: ${tool.description}`);
  }
  // Every tier renders from the tree check, so the whole system prompt is what the chat tree shares.
  for (const part of await promptParts(assembly, purpose, planned, { ...sources, sessionIdentity: identityOf(purpose) })) shared(`prompt ${part.label}`, part.text);

  for (const skill of catalogDefinitions.skills.skills.values()) {
    if (!reader(`skill:${skill.id}`)) continue;
    rendered.push(...skillSurfaces(skill, reader));
  }
  // A persona renders for its own projected grant: its declared tools that the live selection serves and the
  // dispatcher's plan can run, with the tools every child gets (ARCH-STRUCTURE-031).
  for (const persona of catalogDefinitions.personas.values()) {
    if (persona.kind !== "persona" || !reader(`persona:${persona.name}`)) continue;
    const grant = availableToolNames(personaToolNames(persona, catalogDefinitions.personas), live).filter((name) => !persona.tools.includes(name) || planned.usable.has(name));
    own(`persona ${persona.name}`, personaInstructions(persona, catalogDefinitions.skills, agentCapabilityCheck(new Set(grant.map((name) => planned.registrationIdentities.get(name) ?? name)), availability, grantedSubagentTypes(persona, catalogDefinitions.personas))));
  }

  own("postamble", compileOutput({}).instructions(has("bash")));
  for (const contribution of live.contributions) {
    if (contribution.domain !== "turnReminders") continue;
    for (const state of ["on", "still", "off"] as const) own(`reminder ${contribution.id} ${state}`, contribution.value[state](has));
  }
  // A review fires only the halves whose write tool the selection holds.
  const reviewHalves = (["memory", "skill"] as const).filter((half) => has(half === "memory" ? "memory" : "skill_manage"));
  if (reviewHalves.length > 0) own("learning review", reviewInstruction(reviewHalves, has));

  own("opening reminder", createModelReminders("matrix", 1_000)([{ kind: "user", content: "Start.", origin: "human" }], environmentFacts(linkedWorktree), has).map(({ content }) => content).join("\n"));
  own("save-round notice", renderSessionNotesAutoCompactFallback({ has, role: purpose === CHAT || purpose === UNATTENDED_CHAT ? "root" : "child", savedDesignIntent: "none" }));
  if (!chat) own("budget trailer", JSON.stringify(createBudgetNudge(10, true).applyTrailer([{ toolUseId: "matrix", content: [], outcome: "ok" }], 9)));

  let nudge: string | undefined;
  await createPendingWorkNudge({ providerSessionKey: "matrix", pushUser: async (content) => { nudge = content; } }).turnEndedWithoutWait(1);
  own("pending-work nudge", nudge);
  own("wait-expired notice", await waitExpiredNotice());
  own("reset opening", await resetOpening({ checkpoint: undefined, brief: undefined, saved: false, recallAvailable: has("recall"), capabilities: has }));
  own("reset opening with brief", await resetOpening({ checkpoint: undefined, brief: "Do the task.", saved: false, recallAvailable: has("recall"), capabilities: has }));
  const truncated = await limitOutput({ content: "x".repeat(40_000), executionCwd: root, stateDir: projectStateDir(root), artifactScopeId: "matrix", capabilities: has });
  own("truncation notice", truncated.text.slice(-600));
  const budget = await enforceTurnBudget([{ toolUseId: "matrix", toolName: "bash", exempt: false, content: [{ type: "text", text: "y".repeat(20_000) }] }], { budgetChars: 1_000, executionCwd: root, stateDir: projectStateDir(root), artifactScopeId: "matrix", capabilities: has });
  for (const replacement of budget) own("turn budget preview", JSON.stringify(replacement));

  // The results that the usable file and discovery tools give for a path they cannot serve.
  const context = makeContext({ executionCwd: root, ...projectFolders(root), userDataRoot: root, capabilities: has });
  const result = async (name: string, input: RuntimeToolInput) => {
    if (!planned.usable.has(name)) return undefined;
    const content = (await planned.tools.get(name)?.execute(input, context))?.content;
    return typeof content === "string" ? content : JSON.stringify(content);
  };
  own("read missing path", await result("read", { path: join(root, "missing.txt") }));
  own("read binary file", await result("read", { path: join(root, "image.bin") }));
  own("list missing path", await result("list", { path: join(root, "missing") }));

  // The reason that each tool of the live selection gives when its host is absent, such as the web tool's remedy.
  const noHosts = composeModuleRuntimes([]);
  for (const contribution of live.contributions) {
    if (contribution.domain !== "tools") continue;
    for (const [id, registration] of Object.entries(contribution.value.declaration.registrations)) {
      if (!registration.capabilities.every((capability) => live.enabledModuleIds.includes(capability))) continue;
      const built = registration.create({ kernel: planned.kernel, modules: noHosts });
      own(`absent host ${id}`, "unusable" in built && built.unusable ? built.unusable.reason : "reason" in built ? built.reason : undefined);
    }
  }
  if (has("bash")) {
    for (const command of ["vim notes.txt", "less notes.txt", "sleep 30", "git worktree add ../other"]) own(`bash refusal ${command}`, (await interceptBashCommand(command, { capabilities: has }))?.message);
  }
  return { rendered, planned };
}

/** The runtime notice that a park on background work consumes when its process wait expires. */
async function waitExpiredNotice(): Promise<string> {
  const mailbox = new ChatTurnMailbox();
  let notice: string | undefined;
  await createAgentLoopInputWaiter({
    state: () => ({ turnCount: 1, handoffWritten: false, wait: { expiry: { seconds: 60, deadlineMs: Date.now() }, replyWaitIds: [] } }),
    prepareWaitForInput: (signal) => mailbox.prepareWaitForInput(signal),
    scheduleWaitExpiry: (_seconds, expire) => { expire(); return () => {}; },
    consume: async (input) => { if (input.kind === "message") notice = input.text; return "continue"; },
    handBack: async () => {},
  })(true, undefined);
  if (notice === undefined) throw new Error("expected the wait-expired notice");
  return notice;
}

async function renderRequests(composition: FirstPartyModuleComposition, disabledTypes: readonly string[] = []) {
  const requests = [
    ...PROFILES.map((profile) => [CHAT, profile] as const),
    [UNATTENDED_CHAT, PROFILES[0]!] as const,
    [SUBAGENT, PROFILES[0]!] as const,
    [GENERAL_SUBAGENT, PROFILES[0]!] as const,
    [WORKFLOW_AGENT, PROFILES[0]!] as const,
  ];
  // Resolve this configuration once before all profiles request the same snapshot in parallel.
  await catalogAvailability(composition, disabledTypes);
  return Promise.all(requests.map(async ([purpose, profile]) => ({
    purpose, profile, ...await render(composition, composition, purpose, profile, false, disabledTypes),
  })));
}

/** Render every request, but scan identical text only once per configuration. Keep its first source for diagnostics. */
async function renderConfiguration(composition: FirstPartyModuleComposition, disabledTypes: readonly string[] = []): Promise<Rendered[]> {
  return distinct(await renderRequests(composition, disabledTypes));
}

function distinct(requests: Awaited<ReturnType<typeof renderRequests>>): Rendered[] {
  const unique = new Map<string, Rendered>();
  for (const { purpose, profile, rendered } of requests) {
    const label = `${purpose.kind}${purpose.kind === "subagent" ? `:${purpose.renderAs}` : ""} ${profile.model}`;
    for (const entry of rendered) {
      if (!unique.has(entry.text)) unique.set(entry.text, { ...entry, surface: `${label} ${entry.surface}` });
    }
  }
  return [...unique.values()];
}

/** Each place where a rendered text names a capability of a module in `off`, as "<surface>: <module> <mention>". */
function mentions(rendered: readonly Rendered[], off: readonly string[], include: (entry: Rendered) => boolean = () => true): string[] {
  const offTerms = off.flatMap((id) => terms.get(id) ?? []);
  return rendered.filter(include).flatMap((entry) => capabilityMentions(entry.text, offTerms).map(({ module, mention }) => `${entry.surface}: ${module} ${mention}`));
}

/** Texts whose words match a need that they do not state, each with the reason. */
const NOT_A_NEED: readonly { readonly surface: string; readonly needs: readonly string[]; readonly reason: string }[] = [
  { surface: "skill resource page-design/references/method.md", needs: ["publishing", "starting agents"], reason: "a page's CSS and script: a flex child, Array.push, and a design that commits to one theme" },
  { surface: "skill resource claude-artifact/references/claude-frame.md", needs: ["publishing"], reason: "an artifact's published changes on claude.ai" },
  { surface: "skill resource prompt-optimization/optimize.py", needs: ["starting agents"], reason: "program code, where a child is a candidate prompt" },
  { surface: "skill load agent-browser", needs: ["workflows"], reason: "the workflow content that the agent-browser CLI prints" },
  ...["load pr-shepherd", "resource pr-shepherd/references/generated-files.md", "resource pr-shepherd/references/stacked-pull-requests.md"].map((surface) => ({ surface: `skill ${surface}`, needs: ["workflows"], reason: "the CI workflows of a repository" })),
];

/** Each place where a rendered text states a need that no module left on can meet, as "<surface>: <need>: <sentence>". */
function unmet(rendered: readonly Rendered[], off: readonly string[]): string[] {
  return rendered.flatMap((entry) => unmetNeeds(entry.text, off)
    .filter(({ need }) => !NOT_A_NEED.some(({ surface, needs }) => entry.surface.endsWith(surface) && needs.includes(need)))
    .map(({ need, sentence }) => `${entry.surface}: ${need}: ${sentence.slice(0, 300)}`));
}

/** Each description in `schema`, at any depth. */
function schemaDescriptions(schema: unknown): string[] {
  if (Array.isArray(schema)) return schema.flatMap(schemaDescriptions);
  if (typeof schema !== "object" || schema === null) return [];
  return Object.entries(schema).flatMap(([key, value]) => key === "description" && typeof value === "string" ? [value] : schemaDescriptions(value));
}

/** The homes of one tool's text in a request: its description, the schema's own description, and each top-level
 *  field, which holds the descriptions nested under it. */
function toolHomes(name: string, tool: RuntimeTool): { home: string; text: string }[] {
  const entries = Object.entries(tool.inputSchema);
  const properties: unknown = entries.find(([key]) => key === "properties")?.[1];
  const fields = typeof properties === "object" && properties !== null ? Object.entries(properties) : [];
  return [
    { home: `tool ${name} description`, text: tool.description },
    { home: `tool ${name} schema`, text: schemaDescriptions(entries.filter(([key]) => key !== "properties").map(([, value]) => value)).join("\n") },
    ...fields.map(([field, value]) => ({ home: `tool ${name} field ${field}`, text: schemaDescriptions(value).join("\n") })),
  ];
}

/** The homes of the tool context part: each tool's guidelines, one home each, each tool's examples, and each
 *  cross-tool guideline that remains. Two tools that give the same guideline render it once (`renderToolContext`),
 *  so it is one home. */
function toolContextHomes(tools: ReadonlyMap<string, RuntimeTool>, toolContext: string): { home: string; text: string }[] {
  const homes = new Map<string, string>();
  let rest = toolContext;
  const take = (home: string, text: string, rendered: string): void => {
    if (!homes.has(text)) homes.set(text, home);
    rest = rest.replace(rendered, "");
  };
  for (const [name, tool] of tools) {
    for (const [index, guideline] of [...tool.promptGuidelines ?? [], ...tool.livePromptGuidelines?.() ?? []].entries()) take(`tool ${name} guideline ${index}`, guideline, `- ${guideline}`);
    if (tool.promptExamples) take(`tool ${name} examples`, tool.promptExamples, `## ${name}\n${tool.promptExamples}`);
  }
  for (const [index, guideline] of rest.split(/\n- /).slice(1).entries()) if (!homes.has(guideline)) homes.set(guideline, `cross-tool guideline ${index}`);
  return [...homes].map(([text, home]) => ({ home, text }));
}

const sentencesOf = (text: string): string[] => text
  .split(/\n+|(?<=[.!?])\s+/)
  .map((sentence) => sentence.replace(/^[-*\d.\s]+/, "").replace(/\s+/g, " ").trim())
  .filter((sentence) => sentence.split(" ").length >= 6);

// The single-question shorthand of ask_user shares its option subschema and its header field with `questions[]`, so
// each renders under both question shapes; removing the copy needs a schema-shape change. Only the top-level `image`
// field states how to name an image.
const SHARED_QUESTION_FIELD_HOMES = new Set(["tool ask_user field options,tool ask_user field questions", "tool ask_user field header,tool ask_user field questions"]);
const exempt = (homes: ReadonlySet<string>): boolean => SHARED_QUESTION_FIELD_HOMES.has([...homes].toSorted().join(","));
// Every short-form tool's one line ends with the same call hint, because each line must stand alone (ARCH-CONTEXT-038).
const SHORT_FORM_HINT = "Call with {} to read its full contract first.";

/** The modules that a selection leaves off once dependents follow their dependencies. */
const turnedOff = (composition: FirstPartyModuleComposition): string[] => ALL_IDS.filter((id) => !composition.enabledModuleIds.includes(id));

describe("capability render matrix", () => {
  let allOn: Awaited<ReturnType<typeof renderRequests>>;
  beforeAll(async () => { allOn = await renderRequests(selection([])); });

  // An off case proves something only for a module that the all-on render names.
  test("the all-on render names every optional module", () => {
    const named = new Set(capabilityMentions(allOn.flatMap(({ rendered }) => rendered.map((entry) => entry.text)).join("\n"), NAMED).map((mention) => mention.module));
    expect(NAMED.map((module) => module.id).filter((id) => !named.has(id))).toEqual([]);
  });

  for (const module of NAMED) {
    test(`with ${module.id} off, no text names it or a module that needs it`, async () => {
      const composition = selection([module.id]);
      expect(mentions(await renderConfiguration(composition), turnedOff(composition))).toEqual([]);
    });
  }

  // PI-CAP-021: no text asks for work that only a module turned off can do. Only the selections that leave some need
  // unmet can fail, so the cases are each module that meets a need, each set of modules that meets one together, and
  // Minimal. The development module stays off: its text is about Flywheel's own code, which has commits, workflows, and
  // children of its own. An agent that no module can start reads nothing.
  const UNMET_SELECTIONS = new Map<string, readonly string[]>([
    ...IMPLIED_CAPABILITIES.flatMap(({ needs }) => [...needs.map((id) => [id]), needs]).map((off) => [off.join(" and "), off] as const),
    ["every module", ALL_IDS],
  ]);
  for (const [name, off] of UNMET_SELECTIONS) {
    test(`with ${name} off, no text asks for work that only it can do`, async () => {
      const composition = selection([...off, "development"]);
      const left = turnedOff(composition);
      const read = (await renderRequests(composition)).filter(({ purpose }) =>
        !(purpose.kind === "subagent" && left.includes("subagents")) && !(purpose.kind === "workflow-agent" && left.includes("workflows")));
      expect(unmet(distinct(read), left)).toEqual([]);
    });
  }

  // ARCH-CONTEXT-035: a rule has one home in a request. The homes are the system prompt parts, with the tool context
  // split into each tool's guidelines, each tool's examples, and each cross-tool guideline, and each tool description
  // and each field of each tool schema.
  test("no sentence of one request appears in two homes", () => {
    const duplicates = allOn.flatMap(({ purpose, profile, rendered, planned }) => {
      const homes = [
        ...rendered.filter((entry) => entry.surface.startsWith("prompt ")).flatMap((entry) => entry.surface === "prompt tool context"
          ? toolContextHomes(planned.tools, entry.text)
          : [{ home: entry.surface, text: entry.text }]),
        ...[...planned.tools].flatMap(([name, tool]) => toolHomes(name, tool)),
      ];
      const seen = new Map<string, Set<string>>();
      for (const { home, text } of homes) {
        for (const sentence of sentencesOf(text)) seen.set(sentence, (seen.get(sentence) ?? new Set()).add(home));
      }
      return [...seen].filter(([sentence, at]) => at.size > 1 && !exempt(at) && sentence !== SHORT_FORM_HINT).map(([sentence, at]) => `${purpose.kind} ${profile.model}: "${sentence}" in ${[...at].join(", ")}`);
    });
    expect(duplicates).toEqual([]);
  });

  // An agent that delegates work on an image that it sees forwards the image, not a description (PI-AGENT-142). The
  // subagent, message_session, and workflow tools each give the rule, and the request states it once.
  test("a chat with several tools that forward images states the rule to forward the image itself once", () => {
    const { rendered, planned } = allOn.find(({ purpose, profile }) => purpose === CHAT && profile === PROFILES[0])!;
    expect(["subagent", "workflow"].filter((name) => !planned.tools.has(name))).toEqual([]);
    const context = rendered.find((entry) => entry.surface === "prompt tool context")?.text ?? "";
    expect(context.split("pass the image itself in `images`, by the id shown next to it, and never only a description of it.")).toHaveLength(2);
  });

  test("Minimal turns every module off, and no text names one", async () => {
    const composition = selection(ALL_IDS);
    expect(composition.enabledModuleIds).toEqual([]);
    expect(mentions(await renderConfiguration(composition), ALL_IDS)).toEqual([]);
  });

  test("a chat names workflows in On mode", () => {
    const on = allOn.find(({ purpose, profile }) => purpose === CHAT && profile === PROFILES[0])!;
    expect(mentions(on.rendered, ["workflows"]).length).toBeGreaterThan(0);
  });

  test("a chat names workflows in Ask mode", async () => {
    const composition = selection([]);
    const ask = await render(composition, composition, CHAT, PROFILES[0], true);
    expect(mentions(ask.rendered, ["workflows"]).length).toBeGreaterThan(0);
  });

  test.each([SUBAGENT, WORKFLOW_AGENT])(
    "a tree-hosted $kind keeps the tree's shared bytes after a live disable, and its own text names no module turned off", async (purpose) => {
      const capture = selection([]);
      const original = allOn.find((request) => request.purpose === purpose)!;
      const sharedOf = (rendered: readonly Rendered[]) => rendered.filter((entry) => entry.shared).map((entry) => `${entry.surface}\n${entry.text}`);
      const modelsTool = (rendered: readonly Rendered[]) => rendered.filter((entry) => entry.surface.startsWith("tool models "));
      for (const id of ["subagents", "workflows", "web", "recall", "bash"]) {
        const live = selection([id]);
        const off = turnedOff(live);
        const narrowed = await render(capture, live, purpose);
        expect(sharedOf(narrowed.rendered)).toEqual(sharedOf(original.rendered));
        expect(mentions(narrowed.rendered, off, (entry) => !entry.shared)).toEqual([]);
        expect(createCapabilityNarrowing(() => capture).due([], { moduleIds: narrowed.planned.turnedOff, types: [] })?.moduleIds).toEqual(expect.arrayContaining(off.filter((offId) => capture.contributions.some((contribution) => contribution.module === offId && contribution.domain === "tools"))));
        // A child gets no workflow starter, so only `models` of the Workflows tools reaches it; it stays advertised.
        if (id === "workflows") {
          expect(original.rendered.some((entry) => entry.surface.startsWith("tool workflow "))).toBe(false);
          expect(modelsTool(narrowed.rendered).length).toBeGreaterThan(0);
          expect(modelsTool(narrowed.rendered)).toEqual(modelsTool(original.rendered));
          expect(narrowed.planned.usable.has("models")).toBe(false);
        }
      }
    },
  );

  /** Each pointer in `rendered` to a skill, or a resource of a skill, that an agent with every tool reads with every
   *  type on and that leaves with `disabledTypes`: a skill id or a resource file name in backticks. */
  async function pointersToWhatLeft(rendered: readonly Rendered[], disabledTypes: readonly string[]): Promise<string[]> {
    const [on, off] = await Promise.all([catalogAvailability(selection([]), []), catalogAvailability(selection([]), disabledTypes)]);
    const reader = (availability: DefinitionAvailabilitySnapshot) => agentCapabilityCheck(new Set(["skill", "subagent", "workflow", "bash"]), availability, undefined);
    const left = [...on.skills.values()].filter((skill) => skill.modelInvocable && off.skills.get(skill.id)?.modelInvocable !== true).map((skill) => skill.id);
    for (const skill of catalogDefinitions.skills.skills.values()) {
      if (!reader(off)(`skill:${skill.id}`)) continue;
      const kept = new Set(offeredSkillResources(skill, reader(off)).map((resource) => resource.path));
      left.push(...offeredSkillResources(skill, reader(on)).filter((resource) => !kept.has(resource.path)).map((resource) => resource.path.split("/").at(-1) ?? resource.path));
    }
    return rendered.flatMap((entry) => left.filter((name) => entry.text.includes(`\`${name}\``)).map((name) => `${entry.surface}: ${name}`));
  }

  // An agent type that is off works like a module that is off: no text names it (R4). The spelling of a type is the
  // lint's, read unmasked, so a code span that grammar masking would pass still counts here.
  const CORE_TYPES = Object.entries(AGENT_TYPE_PHRASES);
  for (const off of [...CORE_TYPES.map((entry) => [entry]), CORE_TYPES]) {
    const types = off.map(([type]) => type);
    test(`with ${types.length === 1 ? `the ${types[0]} type` : "every core type"} off, no text that an agent reads names it`, async () => {
      const rendered = await renderConfiguration(selection([]), types);
      expect(rendered.flatMap((entry) => off.flatMap(([type, phrases]) => phrases.flatMap((pattern) => {
        const found = pattern.exec(entry.text)?.[0];
        return found === undefined ? [] : [`${entry.surface}: ${type} ${found}`];
      })))).toEqual([]);
      expect(await pointersToWhatLeft(rendered, types)).toEqual([]);
    });
  }

  // R5: the review method needs every reviewer it declares, and no advisor; every other bundled skill stays.
  test("the bundled skill catalog drops only code-review while reviewers or one reviewer role are off, and keeps it with the advisor off", async () => {
    const offered = async (disabledTypes: readonly string[]) => [...(await catalogAvailability(selection([]), disabledTypes)).skills.values()].filter((skill) => skill.modelInvocable).map((skill) => skill.id);
    const all = await offered([]);
    const left = async (disabledTypes: readonly string[]) => { const kept = new Set(await offered(disabledTypes)); return all.filter((id) => !kept.has(id)); };
    expect(all).toContain("code-review");
    expect(await left(["advisor"])).toEqual([]);
    expect(await left(["reviewer"])).toEqual(["code-review"]);
    expect(await left(["reviewer-security"])).toEqual(["code-review"]);
  });

  test("a bundled example workflow that runs reviewer personas is not offered while one of its reviewers is off", async () => {
    const authoring = catalogDefinitions.skills.skills.get("workflow-authoring");
    if (!authoring) throw new Error("the catalog installs workflow-authoring");
    const offered = async (disabledTypes: readonly string[]) => offeredSkillResources(authoring, agentCapabilityCheck(new Set(["skill", "subagent", "workflow", "bash"]), await catalogAvailability(selection([]), disabledTypes), undefined)).map((resource) => resource.path);
    const reviewerExamples = ["examples/build-review-loop.workflow.yaml", "examples/lens-review.workflow.yaml"];
    expect(await offered([])).toEqual(expect.arrayContaining([...reviewerExamples, "references/review-briefs.md"]));
    expect((await offered(["reviewer"])).filter((path) => [...reviewerExamples, "references/review-briefs.md"].includes(path))).toEqual([]);
    expect((await offered(["reviewer-security"])).filter((path) => reviewerExamples.includes(path))).toEqual(["examples/build-review-loop.workflow.yaml"]);
  });

  // One reviewer role off leaves the others on, so reviewer text stays, but no text names a persona of that role.
  test("with one reviewer role off, no text that an agent reads names a persona of that role", async () => {
    const roles = vocabulary.types.filter((type) => type.id.startsWith("type:reviewer-"));
    expect(roles.length).toBeGreaterThan(0);
    for (const role of roles) {
      const rendered = await renderConfiguration(selection([]), [role.id.slice("type:".length)]);
      expect(rendered.flatMap((entry) => capabilityMentions(entry.text, [role]).map(({ mention }) => `${entry.surface}: ${mention}`))).toEqual([]);
      expect(await pointersToWhatLeft(rendered, [role.id.slice("type:".length)])).toEqual([]);
    }
  }, 60_000);

  test("chat keeps local checks with every type off, restores dispatch with one type, and offers independent investigation only with a suitable type", async () => {
    const capture = selection([]);
    const everyType = [...new Set([...definitions.personas.values()].map((agent) => agent.kind === "persona" ? agent.role : "general"))];
    const chatWith = async (disabledTypes: readonly string[]) => {
      const config = { ...runtimeConfig, moduleSections: { ...runtimeConfig.moduleSections, subagents: { disabled_types: disabledTypes } } };
      const assembly: PromptAssembly = { projectRoot: root, userDataRoot: root, accountHome: root, scratchDir: join(root, "session", "scratch"), definitions, runtimeConfig: config, capture, live: capture, workflowsMode: "on", servingModel: PROFILES[0]!, hosts: true };
      const planned = await planPromptRequest(assembly, { personas: definitions.personas, purpose: CHAT, askUser: true });
      const prompt = (await promptParts(assembly, CHAT, planned, sources)).map((part) => part.text).join("\n");
      return {
        tools: [...planned.tools.keys()],
        roster: prompt.includes("# Subagents"),
        localCheck: prompt.includes("a nearby working case"),
        investigation: prompt.includes("a fresh subagent"),
        sharedAssumption: prompt.includes("options share a questionable assumption"),
      };
    };

    const allOff = await chatWith(everyType);
    expect(allOff.tools).not.toContain("subagent");
    expect(allOff.roster).toBe(false);
    expect(allOff.tools).toContain("workflow");
    expect(allOff.localCheck).toBe(true);
    expect(allOff.investigation).toBe(false);
    expect(allOff.sharedAssumption).toBe(false);
    const explorerOn = await chatWith(everyType.filter((type) => type !== "explorer"));
    expect(explorerOn.tools).toContain("subagent");
    expect(explorerOn.roster).toBe(true);
    expect(explorerOn.investigation).toBe(true);
    expect(explorerOn.sharedAssumption).toBe(true);
    expect((await chatWith(everyType.filter((type) => type !== "general"))).investigation).toBe(true);
    const advisorOnly = await chatWith(everyType.filter((type) => type !== "advisor"));
    expect(advisorOnly.tools).toContain("subagent");
    expect(advisorOnly.localCheck).toBe(true);
    expect(advisorOnly.investigation).toBe(false);
  });
});
