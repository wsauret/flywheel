/**
 * The text that each switch of the built-in instructions turns on and off for one chat (PI-CAP-036). It renders the
 * chat's next prompt, and the prompt of an agent that the chat starts, with a section on and with it off, through the
 * code that assembles every prompt, and gives the passages that differ. A person therefore reads what a switch
 * changes, never a copy or a description of it.
 */

import { diffArrays } from "diff";
import { readPromptAssets } from "../../../../../infra/definitions/agent-assets/system-prompt.js";
import { detectModelFamily } from "../../../../../infra/providers/llm/models/model-family.js";
import { neededPromptSection, PROMPT_SECTION_SWITCHES, promptSectionsOff, type PromptSectionPassage, type PromptSectionPreview, type PromptSectionSwitch } from "../../../../../protocol/settings/prompt-sections.js";
import { childServingSeat } from "../../../../config/models/role-selection.js";
import { AGENT_ROLE_IDS, WORKFLOW_AGENT_ROLE_ID, type ResolvedRoles } from "../../../../config/roles.js";
import type { AgentPurpose } from "../../../types.js";
import { DEFAULT_MODEL_INTERACTION_PROFILE, resolveModelInteractionProfile, type ModelInteractionProfile } from "../../../request/prompt/model-interaction-profile.js";
import { requestSystemPromptOptions } from "../../../request/prompt/request-system-prompt.js";
import { buildSystemPromptParts, type SystemPromptPart } from "../../../request/prompt/system-prompt.js";
import { childRunOptions, planFirstRequest, type RunCapabilitySource } from "../../../request/request-inputs.js";
import { requestCapabilities } from "../../../request/request-tool-surface.js";
import { openRoleSetting, runRolePick } from "../../../request/roles/role-pick.js";

/** The parts of one reader's prompt while the sections of `off` are off. */
type RenderPrompt = (off: readonly PromptSectionSwitch[]) => Promise<readonly SystemPromptPart[]>;

/** A subagent stands for every agent that the chat starts: they share the tools, the instructions, and the selection
 *  of their tree. */
const STARTED_AGENT: AgentPurpose = { kind: "subagent", renderAs: "subagent", parentToolUseId: "section-preview" };

/** Whole lines with the blank lines after them, split after each sentence. Joined, the pieces are `text`. */
const sentences = (text: string): string[] => text.split(/(?<=\n)(?=[^\n])|(?<=[.!?] )(?=\S)/);

/** The passages of `on` that `off` leaves out or states in other words, in the order of the prompt. */
function changedPassages(on: readonly SystemPromptPart[], off: readonly SystemPromptPart[]): readonly PromptSectionPassage[] {
  const labels = new Set([...on, ...off].map((part) => part.label));
  const textOf = (parts: readonly SystemPromptPart[], label: string): string => parts.find((part) => part.label === label)?.text ?? "";
  return [...labels].flatMap((label) => {
    const passages: { on: string; off: string }[] = [];
    let open: { on: string; off: string } | undefined;
    // A blank line that a neighbour left behind is no change of the sentence before it.
    for (const change of diffArrays(sentences(textOf(on, label)), sentences(textOf(off, label)), { comparator: (left, right) => left.trimEnd() === right.trimEnd() })) {
      if (!change.added && !change.removed) { open = undefined; continue; }
      if (open === undefined) passages.push(open = { on: "", off: "" });
      open[change.removed ? "on" : "off"] += change.value.join("");
    }
    return passages.map((passage) => ({ on: withoutEdges(passage.on), off: withoutEdges(passage.off) })).filter((passage) => passage.on !== "" || passage.off !== "");
  });
}

/** `text` without the blank lines and the chapter rules around it, which divide it from its neighbours. The indent of
 *  its first line stays, because it shows a nested item. */
const withoutEdges = (text: string): string => text.replace(/^(?:[ \t]*(?:---)?[ \t]*\n)+/, "").replace(/(?:\n\s*(?:---)?\s*)+$/, "").trimEnd();

/** The model that the chat's next request runs on, or undefined while no model can serve it. */
async function chatModel({ options, conversation }: RunCapabilitySource, roles: ResolvedRoles): Promise<string | undefined> {
  const authored = await options.requestSelection?.(roles);
  if (authored === undefined) return undefined;
  const open = openRoleSetting(authored);
  return (open && await runRolePick(options, conversation).held(open))?.model ?? authored.model;
}

// The prompt reads the model's guidance from the profile, which follows the model alone. The family decides only the
// file-edit tool.
const profileOf = (model: string | undefined): ModelInteractionProfile => model === undefined ? DEFAULT_MODEL_INTERACTION_PROFILE : resolveModelInteractionProfile(model, detectModelFamily(model) ?? "chat-completions");

/** Reads the preview of every switch for the chat that `input` describes. It starts no turn, sends no request, and
 *  writes no fact. */
export async function previewPromptSections(input: RunCapabilitySource): Promise<readonly PromptSectionPreview[]> {
  const { options } = input;
  const [assets, roles] = await Promise.all([readPromptAssets(options), options.resolveRoles?.() ?? new Map()]);
  /** The prompt of one reader, without the inputs that no switch changes, such as the environment and the memory. */
  const promptOf = async (reader: RunCapabilitySource) => {
    const { request, moduleSnapshot, modules, sessionIdentity } = await planFirstRequest(reader);
    const on = (profile: ModelInteractionProfile): RenderPrompt => {
      const rendered = new Map<string, Promise<readonly SystemPromptPart[]>>();
      return (off) => {
        const key = off.join(",");
        const held = rendered.get(key) ?? requestSystemPromptOptions({
          purpose: reader.options.purpose, ...assets, agentsMd: undefined, envBlock: undefined, scratchDir: undefined, checkpoint: false, selfDebug: false,
          // An agent gets its identity when it starts, and no word of it follows a switch.
          sessionIdentity: reader === input ? sessionIdentity : undefined, interactionProfile: profile, moduleSnapshot, tools: request.tools, registrationIdentities: request.registrationIdentities,
          kernel: { ...request.kernel, promptSectionsOff: off }, modules, memory: () => null,
        }).then(buildSystemPromptParts);
        rendered.set(key, held);
        return held;
      };
    };
    return { request, on };
  };

  const model = await chatModel(input, roles);
  const chat = await promptOf(input);
  const has = requestCapabilities(chat.request);
  // The models that an agent of this chat can start on. A general agent runs on the chat's. A Chat edit of the session
  // also takes over the other subagents, but not the agents of a workflow, which has its own model settings.
  const startModels = new Set([
    ...has("subagent") && has("type:general") ? [model] : [],
    ...has("subagent") ? AGENT_ROLE_IDS.filter((roleId) => has(`type:${roleId}`)).map((roleId) => childServingSeat(roleId, roles).selection?.model) : [],
    ...has("workflow") ? [roles.get(WORKFLOW_AGENT_ROLE_ID)?.model] : [],
  ]);
  // Agents on models with the same guidance read the same text, so one prompt stands for them.
  const agentModels = new Map<ModelInteractionProfile["modelGuidance"], string[]>();
  for (const agentModel of startModels) {
    if (agentModel === undefined) continue;
    const guidance = profileOf(agentModel).modelGuidance;
    agentModels.set(guidance, [...agentModels.get(guidance) ?? [], agentModel]);
  }
  const renderChat = chat.on(profileOf(model));
  const agent = agentModels.size === 0 ? undefined : await promptOf({ ...input, options: childRunOptions(options, { purpose: STARTED_AGENT }) });
  const agents = agent === undefined ? [] : [...agentModels.values()].map((models) => ({ models, render: agent.on(profileOf(models[0])) }));

  const disabled = options.captureRuntimeConfig().disabledPromptSections;
  const previews: PromptSectionPreview[] = [];
  for (const { id } of PROMPT_SECTION_SWITCHES) {
    // Each switch renders several prompts, so the event loop takes other work between two of them.
    await new Promise<void>((resolve) => { setImmediate(resolve); });
    // The other switches stay as they are, except the one that this section needs to be on.
    const others = disabled.filter((other) => other !== id && other !== neededPromptSection(id));
    const passagesOf = async (render: RenderPrompt) => changedPassages(await render(promptSectionsOff(others)), await render(promptSectionsOff([...others, id])));
    const chatPassages = await passagesOf(renderChat);
    const chatText = new Set(chatPassages.map((passage) => JSON.stringify(passage)));
    const byText = new Map<string, { models: string[]; passages: readonly PromptSectionPassage[] }>();
    for (const { models, render } of agents) {
      const passages = (await passagesOf(render)).filter((passage) => !chatText.has(JSON.stringify(passage)));
      const key = JSON.stringify(passages);
      const same = byText.get(key);
      if (same) same.models.push(...models);
      else byText.set(key, { models: [...models], passages });
    }
    const agentTexts = [...byText.values()].filter(({ passages }) => passages.length > 0).map(({ models, passages }) => ({
      reader: byText.size === 1 ? { kind: "agents" as const } : { kind: "agents" as const, models }, passages,
    }));
    const texts = [...chatPassages.length > 0 ? [{ reader: { kind: "chat" as const }, passages: chatPassages }] : [], ...agentTexts];
    previews.push(texts.length > 0 ? { id, texts } : { id, texts, reason: withoutText(id) });
  }
  return previews;

  function withoutText(id: PromptSectionSwitch): string {
    if (id === "model-tuning") return model === undefined ? "No model can serve this session now." : `Flywheel has no extra guidance for ${model}.`;
    if ((id === "publishing" || id === "worktrees") && !has("bash")) return "The shell tool is off, and this text is about work in a shell.";
    if (id === "worktrees" && !has("skill:worktree-lifecycle")) return "The skill that this text tells agents to load is not available.";
    return "Your own engineering-doctrine.md file replaces this text.";
  }
}