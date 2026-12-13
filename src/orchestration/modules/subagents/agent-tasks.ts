import type { ModuleAgentTasks } from "../../module-contract/module-agent-tasks.js"
import { renderSubagentRoster, buildSubagentTask, SUBAGENT_HANDOFF_SCHEMA, validateDispatchInput } from "./execution/prompts.js"
import { createFilteredSubagentStream, createSubagentStats } from "./execution/result/stream-filter.js"
import { subagentToolWith } from "./tool.js"
import { publicationReminder } from "./execution/publication-reminder.js"

export const subagentTasks: ModuleAgentTasks = {
  toolId: "subagent",
  handoffSchema: SUBAGENT_HANDOFF_SCHEMA,
  completionReminder: publicationReminder,
  // The one reader is the chat routing benchmark, which runs with every module on.
  roster: (agents) => renderSubagentRoster(agents, () => true, false),
  tool: (execute) => subagentToolWith(execute, () => true, false),
  task: buildSubagentTask,
  validate: (input, agents) => {
    const result = validateDispatchInput(input, agents, [...agents.keys()])
    return result.ok ? { ok: true, agentType: result.dispatch.agentType } : { ok: false }
  },
  observe: (agentType) => {
    const textState = { finalAssistantText: "" }
    const onEvent = createFilteredSubagentStream({ agentType, stats: createSubagentStats(), textState, onRenderEvent: () => {} })
    return { onEvent, finalAssistantText: () => textState.finalAssistantText }
  },
}
