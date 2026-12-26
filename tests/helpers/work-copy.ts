import type { UnlandedWork } from "../../src/infra/substrate/file-mutations/unlanded-work.js"
import type { ExecutionEnvironment, WorkCopy } from "../../src/orchestration/agent-runtime/tools/environment/execution-environment.js"
import { LOCAL_ENVIRONMENT } from "../../src/orchestration/agent-runtime/tools/environment/local-environment.js"
import type { FirstPartyModuleComposition } from "../../src/orchestration/module-contract/module-catalog.js"
import type { ExecutionEnvironmentLaunch, ModuleExecutionEnvironments } from "../../src/orchestration/module-contract/module-execution-environments.js"

type Purpose = "handoff" | "child" | "pause" | "end"
type Landing = { readonly kind: "landed" } | { readonly kind: "refused"; readonly text: string } | { readonly kind: "unlanded"; readonly work: UnlandedWork }

export const LANDED: Landing = { kind: "landed" }
export const REFUSED: Landing = { kind: "refused", text: "Both versions wait in src/a.ts." }
export const UNLANDED = { kind: "unlanded", work: { reason: "src/a.ts still conflicts", files: ["src/a.ts"], kept: "refs/kept/1" } } as const satisfies Landing

/** An execution environment that runs its tools here and says that they work in a copy. It logs each landing, release,
 *  session that continues, and question about what a landing leaves behind, in order. `land` answers each landing, `LANDED` by default. */
export function workCopyEnvironment(input: {
  readonly land?: (purpose: Purpose, signal: AbortSignal | undefined) => Landing | Promise<Landing>
  readonly leftBehind?: () => string | undefined
  readonly holds?: (path: string) => boolean
  /** What the copy says at once that it keeps. Nothing by default. */
  readonly kept?: () => ReturnType<WorkCopy["kept"]>
  /** The paths that exist where the agent works. Those of this computer by default. */
  readonly pathExists?: (path: string) => Promise<boolean>
  readonly tool?: ExecutionEnvironment["tool"]
  /** The word that marks its agents' rows. None by default. */
  readonly label?: string
} = {}) {
  const log: string[] = []
  function land(purpose: "handoff" | "child", signal?: AbortSignal): Promise<Landing>
  function land(purpose: "pause" | "end", signal?: AbortSignal): Promise<Exclude<Landing, { kind: "refused" }>>
  async function land(purpose: Purpose, signal?: AbortSignal): Promise<Landing> {
    log.push(`land ${purpose}`)
    return await input.land?.(purpose, signal) ?? LANDED
  }
  const workCopy: WorkCopy = {
    holds: input.holds ?? (() => false),
    leftBehind: async () => input.leftBehind?.(),
    land,
    kept: input.kept ?? (() => ({ files: [] })),
    continues: async (sessionId) => { log.push(`session ${sessionId} continues`) },
    childEnded: (sessionId) => { log.push(`child ${sessionId} ended`) },
    release: (cause) => { log.push(`release ${cause}`) },
  }
  const environment: ExecutionEnvironment = {
    ...LOCAL_ENVIRONMENT,
    ...(input.tool ? { tool: input.tool } : {}),
    ...(input.label === undefined ? {} : { label: input.label }),
    files: { ...LOCAL_ENVIRONMENT.files, ...(input.pathExists ? { pathExists: input.pathExists } : {}) },
    workCopy,
  }
  return { log, environment }
}

/** `composition` with a module that opens execution environments, in place of the one that ships: `open` while it is on,
 *  else only for a session that ran before (`installedOnly`). */
export function withExecutionEnvironments(composition: FirstPartyModuleComposition, open: ModuleExecutionEnvironments["open"], installedOnly = false): FirstPartyModuleComposition {
  const contribution = { domain: "executionEnvironments", id: "context-view", module: "context-view", value: { open, serve: () => ({ dispose: async () => {} }) } } as const
  const others = <Contribution extends { readonly domain: string }>(contributions: readonly Contribution[]): Contribution[] => contributions.filter(({ domain }) => domain !== "executionEnvironments")
  return { ...composition, contributions: [...others(composition.contributions), ...installedOnly ? [] : [contribution]], installedContributions: [...others(composition.installedContributions), contribution] }
}

/** The facts of a launch that a test compares. */
export const launchFacts = ({ signal: _signal, onWait: _onWait, commands: _commands, repeatsMeasurement: _repeatsMeasurement, replacedSession: _replacedSession, ...facts }: ExecutionEnvironmentLaunch) => facts