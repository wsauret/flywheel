/**
 * Stateless planner that decides which tools are exposed for a single
 * model turn. Inputs are the request's kernel facts and the module runtimes
 * of this runner; output is an inspectable plan with omission reasons so
 * prompt snapshots and traces can explain the tool surface.
 *
 * The planner names no module. A registration declares its interaction contract,
 * its provider-visible name, its allowlist identity, and its capabilities;
 * everything else a tool needs comes from its own factory over `{ kernel,
 * modules }`. The same map drives both the system-prompt advertisement and
 * prepared-call dispatch (`tool-dispatch.ts`); a tool is present (advertised
 * and runnable), refused (advertised, and its call returns a refusal), or
 * omitted with a reason. The plan's one `usable` set names the tools that are
 * not refused, so the agent's tool notice and its refusals cannot disagree.
 */

import type { ModuleRuntimes } from "../../../../infra/definitions/modules/module-runtime.js";
import type { ToolAction } from "../../../../infra/definitions/workflow/workflow-types.js";
import type { SkillRegistryRevision } from "../../../../workflows/skills/skill-schema.js";
import type { FirstPartyModuleComposition, ToolExposureGate } from "../../../module-contract/module-catalog.js";
import type { KernelToolDeps } from "../kernel-tool-deps.js";
import { exposedToolName, toolRegistryFromComposition, type ToolRegistry } from "./tool-registry.js";
import type { CodeNamespace, DeferredToolFactory, RegisteredTool, ToolFactoryResult } from "../../../module-contract/module-seams.js";
import type { AdvertisedTool, RuntimeTool, ScriptFunction, ToolProfile } from "../types.js";
import { shortFormTool } from "./short-form.js";
import { executionEnvironmentOf } from "../environment/local-environment.js";
import { canonicalModuleIds, moduleDisabledReason, type ModuleId } from "../../../../protocol/runtime/module-ids.js";

const CONTRACT_MISMATCH_REASON = "not selected by the request file edit contract";
const NO_GATE_OMISSIONS: ReadonlyMap<string, string> = new Map();

/** Resolve granted ToolActions to canonical tool names, in action order. */
export function toolNamesForActions(actions: ReadonlyArray<ToolAction>, registry: ToolRegistry): string[] {
  const resolved: string[] = [];
  for (const action of actions) {
    for (const registration of registry.values()) {
      if (registration.action === action && !resolved.includes(registration.tool)) resolved.push(registration.tool);
    }
  }
  return resolved;
}

export interface ToolExposureInput {
  readonly kernel: KernelToolDeps;
  readonly modules: ModuleRuntimes;
  /** Registrations to plan from; the request's module snapshot by default. */
  readonly registry?: ToolRegistry;
  /** Ordinary selection by allowlist identity; ambient tools remain available. */
  readonly selected?: ReadonlySet<string>;
  /** What this agent may call. Every other tool stays advertised, so the
   *  request's tool bytes match an agent that holds them all and share its
   *  prompt cache, but its call is refused. */
  readonly granted?: ToolGrant;
  /** Closed authority that takes precedence over ordinary selection. */
  readonly profile?: ToolProfile;
  /** Pre-construction omissions; the request's module snapshot gate by default. */
  readonly exposureGate?: ToolExposureGate;
  /** The agent's own module selection when it plans from its chat tree's module capture (`SharedTree.modules`),
   *  which is then the kernel's module snapshot. A tool of a module that this selection turned off stays advertised
   *  and refuses its calls, so the tree's agents advertise the same tools (ARCH-RUNTIME-068). */
  readonly live?: FirstPartyModuleComposition;
}

/** The tools an agent may call: `tools` by allowlist identity, and every
 *  ambient tool that `withheld` does not name when `ambient` is set. */
export interface ToolGrant {
  readonly tools: ReadonlySet<string>;
  readonly ambient: boolean;
  readonly withheld?: ReadonlySet<string>;
}

/** The grant of a caller that names a persona's tools. It leaves the ambient tools callable unless it names no tool
 *  at all. */
export function callerToolGrant(tools: readonly string[], withheld?: readonly string[]): ToolGrant {
  return { tools: new Set(tools), ambient: tools.length > 0, ...(withheld ? { withheld: new Set(withheld) } : {}) };
}

export interface ToolExposurePlan {
  /** Eligible name, including script-only names, to its exact registration id. */
  registrationIds: ReadonlyMap<string, string>;
  /** Eligible name to the tool its registration serves, with direct names before their siblings. */
  registrationIdentities: ReadonlyMap<string, string>;
  /** Canonical post-capability and post-allowlist set for this request. */
  eligibleTools: ReadonlyMap<string, RuntimeTool>;
  /** Provider-visible projection. Script-only registrations and external tools are absent. */
  tools: ReadonlyMap<string, RuntimeTool>;
  /** Reasons for omissions from the provider surface or a named script path. */
  omitted: ReadonlyArray<{ name: string; reason: string }>;
  /** Provider-visible names of `tools` whose call this agent may make: every
   *  planned tool that is neither ungranted nor unusable. The one source of
   *  the agent's tool notice and of its refusals. */
  usable: ReadonlySet<string>;
  /** Logical names of the tools that this agent holds but whose surface is missing now, such as web with no search
   *  backend. A general clone inherits them, so its refusal states that cause and not a missing grant. */
  unavailable: ReadonlySet<string>;
  /** The modules whose advertised tools, or advertised parts of a tool, this agent's calls are refused because its
   *  own selection turned them off, in canonical order: exactly what execution refuses for a turned-off module. A
   *  tree-hosted agent's narrowing statement names them (ARCH-CONTEXT-034). */
  turnedOff: readonly ModuleId[];
  /** Complete skill revision advertised and executed by this request. */
  skillRegistry?: SkillRegistryRevision;
}

interface Refinement {
  readonly name: string;
  readonly refine: NonNullable<ToolFactoryResult["refine"]>;
  readonly form: ToolForm;
  /** The reason that the agent may not call the settled tool, which stays advertised. */
  readonly unusable?: string;
}

interface Deferred {
  readonly create: DeferredToolFactory;
  readonly form: ToolForm;
  readonly registrationId: string;
  readonly identity: string;
  readonly granted: boolean;
  /** The reason that the agent may not call the deferred tool, which stays advertised. */
  readonly unusable?: string;
  /** The turned-off modules that `unusable` names. */
  readonly turnedOff?: readonly string[];
}

export async function planToolExposure(input: ToolExposureInput): Promise<ToolExposurePlan> {
  const { kernel, modules } = input;
  const registry = input.registry ?? toolRegistryFromComposition(kernel.moduleSnapshot);
  if (input.profile === "none") {
    return {
      tools: new Map(),
      eligibleTools: new Map(),
      registrationIds: new Map(),
      registrationIdentities: new Map(),
      usable: new Set(),
      unavailable: new Set(),
      turnedOff: [],
      omitted: [...new Set([...registry].flatMap(([id, registration]) => registration.scriptFunction === undefined ? [exposedToolName(id, registration)] : []))]
        .map((name) => ({ name, reason: "excluded by the no-tool profile" })),
    };
  }
  const exposureGate = input.exposureGate ?? kernel.moduleSnapshot.gates
    .find((gate): gate is Extract<FirstPartyModuleComposition["gates"][number], { readonly seam: "toolExposure" }> => gate.seam === "toolExposure")?.gate;
  const gateOmissions = await exposureGate?.({ kernel, modules }) ?? NO_GATE_OMISSIONS;
  const interactionContract = `file-edit:${kernel.fileEditContract ?? "edit"}`;
  const skillRegistry = kernel.skills;

  const tools = new Map<string, RuntimeTool>();
  const omitted: Array<{ name: string; reason: string }> = [];
  const registrationIds = new Map<string, string>();
  const registrationIdentities = new Map<string, string>();
  const refinements: Refinement[] = [];
  const scriptSiblings: { direct: string; registrationId: string; refusal: string | undefined }[] = [];
  const scriptFunctions: { name: string; registrationId: string; registration: RegisteredTool }[] = [];
  // A registration outside the request's file edit contract explains an absence
  // only when no registration inside it provides the same provider-visible name.
  const contractMismatches = new Set<string>();
  let deferred: Deferred | undefined;
  const ungranted = new Set<string>();
  const unusable = new Set<string>();
  const unavailable = new Set<string>();
  const turnedOff = new Set<string>();
  const liveRegistry = input.live && toolRegistryFromComposition(input.live);
  /** Whether the request plans a registration, which every form of one tool answers alike. */
  const admissionOf = (registrationId: string, registration: RegisteredTool): ModuleAdmission => {
    if (input.selected && registration.category !== "ambient" && !input.selected.has(registration.tool)) return { omitted: "not in selected allowlist" };
    const gateOmission = gateOmissions.get(registration.tool);
    return gateOmission ? { omitted: gateOmission } : moduleAdmission(kernel, liveRegistry, registrationId, registration);
  };

  for (const [registrationId, registration] of registry) {
    if (registration.scriptFunction !== undefined) {
      scriptFunctions.push({ name: registration.scriptFunction, registrationId, registration });
      continue;
    }
    const exposedName = exposedToolName(registrationId, registration);
    const identity = registration.tool;
    if (registration.interactionContract !== undefined && registration.interactionContract !== interactionContract) {
      contractMismatches.add(exposedName);
      continue;
    }
    const admission = admissionOf(registrationId, registration);
    if ("omitted" in admission) {
      omitted.push({ name: exposedName, reason: admission.omitted });
      continue;
    }
    const turnedOffReason = admission.turnedOff && moduleDisabledReason(admission.turnedOff);
    const form = toolForm(kernel, registration);
    const built = formed(createIn(input, registrationId, registration), form);
    const advertisedUnusable = kernel.treeHosted
      ? turnedOffReason !== undefined ? advertisedOf(built, turnedOffReason) : built.unusable
      : undefined;
    if (built.unusable && grants(input.granted, registration)) unavailable.add(identity);
    if (built.unusable && !advertisedUnusable) omitted.push({ name: exposedName, reason: built.unusable.reason });
    const tool = advertisedUnusable ? unusableTool(advertisedUnusable.tool, advertisedUnusable.reason) : built.tool;
    if (tool) {
      if (!grants(input.granted, registration)) ungranted.add(tool.name);
      if (advertisedUnusable) unusable.add(tool.name);
      for (const id of advertisedUnusable && admission.turnedOff ? admission.turnedOff : built.turnedOff ?? []) turnedOff.add(id);
      tools.set(tool.name, tool);
      registrationIds.set(tool.name, registrationId);
      registrationIdentities.set(tool.name, identity);
      if (registration.scriptSibling) scriptSiblings.push({ direct: tool.name, registrationId: registration.scriptSibling, refusal: advertisedUnusable?.reason });
      if (built.refine) refinements.push({ name: tool.name, refine: built.refine, form, ...(advertisedUnusable ? { unusable: advertisedUnusable.reason } : {}) });
    }
    if (built.reason) omitted.push({ name: exposedName, reason: built.reason });
    if (built.omissions) omitted.push(...built.omissions);
    if (built.deferred) {
      if (deferred) throw new Error(`Tool registrations '${deferred.registrationId}' and '${registrationId}' both defer construction`);
      deferred = { create: built.deferred, form, registrationId, identity, granted: grants(input.granted, registration), ...(turnedOffReason === undefined ? {} : { unusable: turnedOffReason, turnedOff: admission.turnedOff }) };
    }
  }
  for (const name of contractMismatches) {
    if (!tools.has(name)) omitted.push({ name, reason: CONTRACT_MISMATCH_REASON });
  }

  // Refusals keep the tree's advertised dependencies, but callable tools
  // cannot use them as channels. Both views precede all refinements.
  const advertised = new Map(tools);
  const planned = unusable.size === 0 ? advertised : new Map([...advertised].filter(([name]) => !unusable.has(name)));
  for (const { name, refine, form, unusable: refusal } of refinements) {
    const settled = refine(refusal === undefined ? planned : advertised);
    if (settled.tool) {
      if (settled.requiresGrant && ungranted.has(settled.requiresGrant)) ungranted.add(name);
      const tool = form(settled.tool);
      tools.set(name, refusal === undefined ? tool : unusableTool(tool, refusal));
    } else {
      tools.delete(name);
      registrationIds.delete(name);
      registrationIdentities.delete(name);
      omitted.push({ name, reason: settled.reason });
    }
  }

  for (const name of ungranted) {
    const tool = tools.get(name);
    if (tool) tools.set(name, ungrantedTool(tool));
  }

  // Close the direct projection before adding either kind of script-only tool.
  const eligibleTools = tools;
  const providerTools = new Map([...eligibleTools].filter(([, tool]) => tool.codeMode !== "exclusive"));
  if (deferred) addScriptSurface(deferred);
  const usable = new Set([...providerTools.keys()].filter((name) => !ungranted.has(name) && !unusable.has(name)));
  return {
    eligibleTools, tools: providerTools, omitted, usable, unavailable, turnedOff: canonicalModuleIds([...turnedOff]),
    registrationIds, registrationIdentities, ...(skillRegistry ? { skillRegistry } : {}),
  };

  function addScriptSurface(surface: Deferred): void {
    const codeOnly = codeOnlyTools(input);
    for (const { tool, turnedOff: module } of codeOnly.entries) {
      if (module !== undefined) {
        unusable.add(tool.name);
        turnedOff.add(module);
      }
      eligibleTools.set(tool.name, tool);
      // A module's code-only tools execute only through the deferred tool,
      // so its registration is their capability authority for dispatch-time admission.
      registrationIdentities.set(tool.name, surface.identity);
      registrationIds.set(tool.name, surface.registrationId);
    }

    const admit = (tool: RuntimeTool, granted: boolean, refusal: string | undefined): RuntimeTool => {
      if (!granted) {
        ungranted.add(tool.name);
        return ungrantedTool(tool);
      }
      if (refusal === undefined) return tool;
      unusable.add(tool.name);
      return unusableTool(tool, refusal);
    };

    // A sibling inherits its settled direct tool's grant and refusal.
    for (const { direct, registrationId, refusal } of scriptSiblings) {
      if (!providerTools.has(direct)) continue;
      const sibling = registry.get(registrationId);
      if (!sibling || sibling.tool !== registrationIdentities.get(direct)) throw new Error(`Script registration '${registrationId}' must serve the same tool as '${direct}'`);
      const admission = moduleAdmission(kernel, liveRegistry, registrationId, sibling);
      if ("omitted" in admission) continue;
      const alternate = createIn(input, registrationId, sibling).tool;
      if (alternate === undefined) continue;
      const reason = refusal ?? (admission.turnedOff && moduleDisabledReason(admission.turnedOff));
      for (const id of admission.turnedOff ?? []) turnedOff.add(id);
      const tool = admit(alternate, !ungranted.has(direct), reason);
      eligibleTools.set(tool.name, tool);
      registrationIds.set(tool.name, registrationId);
      registrationIdentities.set(tool.name, sibling.tool);
    }
    const built = surface.create(eligibleTools, codeOnly.namespaces, new Set([...ungranted, ...unusable]), plannedFunctions());
    omitted.push(...built.omissions);
    const tool = admit(surface.form(built.tool), surface.granted, surface.unusable);
    for (const id of surface.turnedOff ?? []) turnedOff.add(id);
    eligibleTools.set(tool.name, tool);
    providerTools.set(tool.name, tool);
    registrationIdentities.set(tool.name, surface.identity);
    registrationIds.set(tool.name, surface.registrationId);
    // A tool with a script result says what a script call resolves to. It says so whether or not this agent may call
    // the code tool, so every agent of a tree advertises the same bytes for the tool. A short form stays one line, so
    // there the full contract says it (ARCH-CONTEXT-038).
    for (const [name, direct] of providerTools) {
      const { scriptResult, contract } = direct;
      if (scriptResult === undefined) continue;
      const line = `${tool.name}: \`tools.${name}(args)\` resolves to \`${scriptResult.type}\`.${scriptResult.note === undefined ? "" : ` ${scriptResult.note}`}`;
      if (contract) providerTools.set(name, { ...direct, contract: () => `${contract()}\n\n${line}` });
      else if (!direct.shortForm) providerTools.set(name, { ...direct, description: `${direct.description.trim()}\n\n${line}` });
    }
  }

  /** The script-only registrations by function name. One that this agent may not call stays as a refusal where the
   *  tree still advertises its tool, so every agent of the tree reads the same script text. */
  function plannedFunctions(): ReadonlyMap<string, ScriptFunction> {
    const functions = new Map<string, ScriptFunction>();
    for (const { name, registrationId, registration } of scriptFunctions) {
      const admission = admissionOf(registrationId, registration);
      if ("omitted" in admission) continue;
      const built = createIn(input, registrationId, registration);
      const missing = kernel.treeHosted ? built.unusable : undefined;
      const tool = built.tool ?? missing?.tool;
      if (!tool) continue;
      const refusal = admission.turnedOff ? moduleDisabledReason(admission.turnedOff) : missing?.reason;
      for (const id of admission.turnedOff ?? []) turnedOff.add(id);
      const settled = refusal !== undefined ? unusableTool(tool, refusal, registration.tool) : grants(input.granted, registration) ? built.tool : ungrantedTool(tool, registration.tool);
      if (settled) functions.set(name, { tool: settled, registrationId, ...(settled === built.tool ? {} : { refused: true as const }), ...(registration.recordsWhenTaken ? { recordsWhenTaken: true } : {}), ...(registration.callSummary ? { callSummary: registration.callSummary } : {}) });
    }
    return functions;
  }
}

/** What a registration's factory builds, with its tool as the agent's execution environment runs it. The code-only tools
 *  of a module do not pass here: they always run on the project's computer. */
function createIn({ kernel, modules }: ToolExposureInput, registrationId: string, registration: RegisteredTool): ToolFactoryResult {
  const { tool, refine, ...built } = registration.create({ kernel, modules });
  const environment = executionEnvironmentOf(kernel);
  return {
    ...built,
    ...tool ? { tool: environment.tool(registrationId, tool, kernel) } : {},
    ...refine ? { refine: (planned) => {
      const settled = refine(planned);
      return settled.tool ? { ...settled, tool: environment.tool(registrationId, settled.tool, kernel) } : settled;
    } } : {},
  };
}

type ModuleAdmission = { readonly omitted: string } | { readonly turnedOff?: readonly string[] };

/** Whether the grant lets the agent call this registration's tool. */
function grants(granted: ToolGrant | undefined, registration: RegisteredTool): boolean {
  return !granted || granted.tools.has(registration.tool)
    || (granted.ambient && registration.category === "ambient" && granted.withheld?.has(registration.tool) !== true);
}

/** A tool the agent sees but may not call. Its advertised fields are the
 *  definition's, and its call returns the refusal before any body runs. A
 *  short-form tool keeps its short form but gives no contract, and it admits
 *  every input to the refusal. A script reads the refusal too, never the advice
 *  to call the tool directly. */
function refusedTool(tool: AdvertisedTool, refusal: string): RuntimeTool {
  const { prepareAdmission: _admission, contract: _contract, directOnly: _directOnly, savedWork: _savedWork, ...advertised } = tool;
  return {
    ...advertised,
    ...tool.shortForm ? { inputValidationSchema: { type: "object", additionalProperties: true } } : {},
    isConcurrencySafe: true,
    executionPolicy: async () => refusal,
    execute: async () => ({ content: refusal, outcome: "error" }),
  };
}

/** The form in which the request offers a registration's tools. */
type ToolForm = <Tool extends AdvertisedTool>(tool: Tool) => Tool;
const FULL_FORM: ToolForm = (tool) => tool;

/** The tree's attendance and the agent's place, at the root or below it (`treeHosted`), fix the form once
 *  (ARCH-CONTEXT-038). So the root advertises the same bytes for the tool on every request, and every agent and
 *  request below the root, refused or not, advertises the same bytes. */
function toolForm(kernel: KernelToolDeps, registration: RegisteredTool): ToolForm {
  const shortForm = registration.shortForm;
  const short = shortForm !== undefined && (shortForm.trees === "always" || kernel.unattendedTree === true
    || (shortForm.trees === "except-attended-root" && kernel.treeHosted === true));
  if (!short) return FULL_FORM;
  const { summary } = shortForm;
  const line = typeof summary === "string" ? summary : summary(kernel.treeCapabilities);
  return (tool) => shortFormTool(tool, line);
}

function formed(built: ToolFactoryResult, form: ToolForm): ToolFactoryResult {
  if (form === FULL_FORM) return built;
  return {
    ...built,
    ...built.tool ? { tool: form(built.tool) } : {},
    ...built.unusable ? { unusable: { ...built.unusable, tool: form(built.unusable.tool) } } : {},
  };
}

/** Whether the agent's modules admit a registration. An agent omits a registration whose capability it lacks, except
 *  a tree-hosted agent, which omits only what its whole tree omits: a module that the tree's capture holds and the
 *  agent's own selection turned off (`ToolExposureInput.live`) leaves the tool advertised, and `turnedOff` names why
 *  the agent may not call it. */
function moduleAdmission(kernel: KernelToolDeps, liveRegistry: ToolRegistry | undefined, registrationId: string, registration: RegisteredTool): ModuleAdmission {
  const missing = registration.capabilities.filter((capability) => !kernel.capabilities.available(capability));
  if (missing.length > 0 && (!kernel.treeHosted || missing.some((capability) => !kernel.moduleSnapshot.enabledModuleIds.includes(capability)))) {
    return { omitted: moduleDisabledReason(missing) };
  }
  const turnedOff = liveRegistry?.has(registrationId) === false
    ? [...new Set([...toolOwners(kernel.moduleSnapshot, registration.tool), ...missing])]
    : missing;
  return turnedOff.length === 0 ? {} : { turnedOff };
}

interface CodeOnlyTools {
  readonly namespaces: readonly CodeNamespace[];
  /** Each tool with the module that the agent's live selection turned off, when its call is refused for that. */
  readonly entries: ReadonlyArray<{ readonly tool: RuntimeTool; readonly turnedOff?: string }>;
}

/** The code-only tools and namespaces that the modules' `codeTools` contributions give the deferred tool. A tool of a
 *  module that the agent's own selection turned off (`ToolExposureInput.live`) stays advertised and refuses its calls. */
function codeOnlyTools({ kernel, modules, live }: ToolExposureInput): CodeOnlyTools {
  const namespaces: CodeNamespace[] = [];
  const entries: Array<CodeOnlyTools["entries"][number]> = [];
  const liveModuleIds = new Set(live?.enabledModuleIds);
  for (const contribution of kernel.moduleSnapshot.contributions) {
    if (contribution.domain !== "codeTools") continue;
    namespaces.push(...contribution.value.namespaces({ kernel, modules }));
    const off = live && !liveModuleIds.has(contribution.module) ? moduleDisabledReason([contribution.module]) : undefined;
    for (const created of contribution.value.create({ kernel, modules })) {
      entries.push(off === undefined ? { tool: created } : { tool: unusableTool(created, off), turnedOff: contribution.module });
    }
  }
  return { namespaces, entries };
}

/** The modules whose tool contributions name `tool` in `composition`. */
function toolOwners(composition: FirstPartyModuleComposition, tool: string): string[] {
  return composition.contributions.flatMap((contribution) => contribution.domain === "tools" && contribution.value.name === tool ? [contribution.module] : []);
}

/** The advertised form of a registration's result that the agent may not call for `reason`. */
function advertisedOf(built: ToolFactoryResult, reason: string): { readonly tool: AdvertisedTool; readonly reason: string } | undefined {
  const tool = built.tool ?? built.unusable?.tool;
  return tool && { tool, reason };
}

/** `name` is the tool that the grant names, which a function that only scripts call can record under another name. */
function ungrantedTool(tool: AdvertisedTool, name = tool.name): RuntimeTool {
  return refusedTool(tool, `The ${name} tool is not granted to this agent. Do not call ${name} again; use the tools your task names.`);
}

function unusableTool(tool: AdvertisedTool, reason: string, name = tool.name): RuntimeTool {
  return refusedTool(tool, unavailableToolText(name, reason));
}

/** What a call of a tool that the agent cannot use now returns, advertised or not. */
export function unavailableToolText(name: string, reason: string): string {
  return `The ${name} tool is unavailable to this agent now: ${reason}. Do not call ${name} again.`;
}
