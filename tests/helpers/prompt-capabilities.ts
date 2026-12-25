import { runsText, SECTION_TERM, type CapabilityCheck } from "../../src/infra/definitions/capability-text.js";
import { toolIdentity } from "../../src/orchestration/module-contract/module-catalog.js";
import type { BuildSystemPromptOptions, ModulePromptFragment } from "../../src/orchestration/agent-runtime/request/prompt/system-prompt.js";

/** The text of a rendered module fragment, whether it states its sections or not. */
export const fragmentText = (text: ModulePromptFragment["text"] | undefined): string | undefined => text === undefined || typeof text === "string" ? text : runsText(text);

/** The fields of a tool that the system prompt reads. */
export type ToolPromptFields = BuildSystemPromptOptions["tools"][number];

/** The tree check of a prompt test that names its tools directly: each tool's logical identity holds, each of
 *  `skills` holds while the skill tool is among the tools, as a request's tree check states it, and every agent type
 *  and every section of the built-in instructions holds, as each does while it is not turned off. */
export function promptCapabilities(tools: ReadonlyArray<{ readonly name: string }>, skills: readonly string[] = []): CapabilityCheck {
  const identities = new Set(tools.map((tool) => toolIdentity(tool.name)));
  return (term) => {
    if (term.startsWith("type:") || term.startsWith(SECTION_TERM)) return true;
    return term.startsWith("skill:") ? identities.has("skill") && skills.includes(term.slice("skill:".length)) : identities.has(term);
  };
}

/** System prompt options for a test that names its tools directly: `capabilities` is the tree check of those tools
 *  (`promptCapabilities`), with `skills` as the model-invocable skills, unless the options state their own. */
export function promptOptions(options: Omit<BuildSystemPromptOptions, "capabilities"> & { readonly capabilities?: CapabilityCheck; readonly skills?: readonly string[] }): BuildSystemPromptOptions {
  const { skills, ...rest } = options;
  return { ...rest, capabilities: options.capabilities ?? promptCapabilities(options.tools, skills) };
}

/** The agent check of an agent that can call the shell and nothing else. */
export const SHELL_CAPABILITIES: CapabilityCheck = promptCapabilities([{ name: "bash" }]);
