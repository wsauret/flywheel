import { WAITING_FOR_REPLY } from "../../../../protocol/client/work/session-controls.js"

/** The background work that a chat waits on, as its runtime counts it. */
export interface AwaitedWorkReading {
  /** The agents that run now: each awaited subagent, and each running agent of an awaited workflow. */
  readonly agents: number
  /** The awaited workflows that run no agent now. */
  readonly workflows: number
  readonly commands: number
  /** The sessions whose reply the chat waits on. */
  readonly replies: number
  /** What the agent whose activity changed last does now. */
  readonly activity: string | undefined
  /** The name of the awaited work that started last, of the work that has one. A command gives its summary, never its text. */
  readonly name: string | undefined
}

/** What a turn that runs and has shown nothing yet says. */
const THINKING = "Thinking"

function counted(count: number, noun: string): string[] {
  return count === 0 ? [] : [`${count} ${noun}${count === 1 ? "" : "s"}`]
}

/** What a chat that waits on background work says in place of a step:
 *  how many it waits on and what they do now ("2 agents: Reading the watcher
 *  tests"), else the count and one name, else the count alone ("Waiting on 2
 *  agents"). A chat that waits only on replies says the words of its status
 *  line. Nothing for a chat that waits on nothing.
 *  The owner of the reading bounds the activity and the name. */
export function awaitedWorkStep(reading: AwaitedWorkReading): string | undefined {
  const parts = [...counted(reading.agents, "agent"), ...counted(reading.workflows, "workflow"), ...counted(reading.commands, "command")]
  if (parts.length === 0) return reading.replies > 0 ? WAITING_FOR_REPLY : undefined
  const detail = (reading.activity ?? reading.name)?.trim()
  if (detail) return `${parts.join(", ")}: ${detail}`
  return `Waiting on ${parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}` : parts[0]}`
}

/** The step of a working chat's row, for every client: the newest activity of
 *  its own open turn, else what it waits on (`awaitedWorkStep`), else
 *  "Thinking" while its turn runs, or is parked on work that just ended.
 *  Nothing for a chat at rest. */
export function workingStep(input: { readonly step: string | undefined; readonly awaited: string | undefined; readonly turnRuns: boolean }): string | undefined {
  return input.step ?? input.awaited ?? (input.turnRuns ? THINKING : undefined)
}
