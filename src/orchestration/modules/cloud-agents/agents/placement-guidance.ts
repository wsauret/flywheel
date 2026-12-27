import { startsAgents, type CapabilityCheck } from "../../../../infra/definitions/capability-text.js"

/** Only while new agents run in the cloud. A worker without children can still send one command (PI-CLOUD-005). */
export function placementGuidance(has: CapabilityCheck): string | undefined {
  if (!startsAgents(has) && !has("bash")) return undefined
  const forms = [
    ...has("subagent") ? ["an input of the `subagent` tool"] : [],
    ...has("subagent") && has("code") ? ["an option of `agent()` in a script"] : [],
    ...has("workflow") ? ["a key of a phase or of one named agent in a workflow file, such as `agents: [build, { agent: uat, needs_this_computer: true }]`"] : [],
  ]
  const parts = ["# Cloud agents"]
  if (forms.length) parts.push(
    "Leave `needs_this_computer` out by default. Flywheel places eligible agents on cloud machines automatically. Do not ask the user where to run them.",
    "Cloud agents start with the current project files, can read scratch files and saved outputs, and return file changes before handoff. Keep ordinary builds, tests, and parallel work in the cloud, even when agents share files.",
    `Set \`needs_this_computer: true\` for a whole agent only when the user asks or the work needs the project's computer throughout, such as testing an installed app. The field is ${forms.join("; ")}.`,
  )
  if (has("bash")) parts.push(
    `When you run in the cloud, use \`needs_this_computer: true\` on one \`bash\` call${has("code") ? " or `tools.bash()` in a script" : ""} for a login, program or network available only on the project's computer. It runs there in a fresh temporary folder with the usual permissions. Omit cwd, mutates and persist_after_exit. Do not copy credentials or repeat an action after an uncertain result.`,
    "For an account query, no files are needed. Optionally name `input_files` and `output_files` as lists of relative paths from your current directory, up to 50 MiB each way. Only named inputs arrive. Only named new files return after success. Check the result for transfer failures.",
  )
  return parts.join("\n\n")
}
