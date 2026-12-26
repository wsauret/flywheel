import { startsAgents, type CapabilityCheck } from "../../../../infra/definitions/capability-text.js"

/** How an agent places the agents that it starts, while new agents of the project start on cloud machines (PI-CLOUD-005).
 *  It is the only text that explains `needs_this_computer`: the dispatch tools and the workflow reference are the same
 *  bytes in every project, and in a project without cloud machines the field changes nothing. Undefined for a reader that
 *  starts no agents. */
export function placementGuidance(has: CapabilityCheck): string | undefined {
  if (!startsAgents(has)) return undefined
  const forms = [
    ...has("subagent") ? ["an input of the `subagent` tool"] : [],
    ...has("subagent") && has("code") ? ["an option of `agent()` in a script"] : [],
    ...has("workflow") ? ["a key of a phase or of one named agent in a workflow file, such as `agents: [build, { agent: uat, needs_this_computer: true }]`"] : [],
  ]
  return `# Cloud agents

Leave \`needs_this_computer\` out by default. Flywheel puts eligible agents on cloud machines automatically. Do not ask the user where to run them.

Cloud agents start with the current project files, can read scratch files and saved outputs, and return file changes before handoff. Keep ordinary builds, tests, and parallel work in the cloud, even when agents share files.

Set \`needs_this_computer: true\` only when the user asks or the task requires a program, device, network, or file available only on the project's computer. Give that work, such as testing the installed app, its own agent. Leave the others in the cloud. The field is ${forms.join("; ")}.`
}
