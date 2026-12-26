/** The installed client in the invented account of `shop-story.ts`, with the scripted model. */
import { join } from "node:path"
import { startTuiUat, stopTuiUat, type TuiUatApp } from "../uat/harness.js"
import { startScriptedProvider, type ScriptedProvider } from "./scripted-provider.js"
import { CONFIG, MODELS, PAST_CHATS, PROFILES, SCRIPT, USAGE } from "./shop-story.js"
import { writePastChats, writeProfiles, writeProject } from "./staged-account.js"

export interface Stage {
  readonly scratchRoot: string
  readonly repository: string
}

export interface StagedClient {
  readonly app: TuiUatApp
  readonly provider: ScriptedProvider
  /** The sample shop, in the isolated home. */
  readonly project: string
}

/** Runs the scene in a new isolated home, and then stops every process of that home and removes it. */
export async function withStagedClient({ scratchRoot, repository }: Stage, scene: (staged: StagedClient) => Promise<void>): Promise<void> {
  const provider = await startScriptedProvider({ directory: scratchRoot, models: MODELS, accounts: USAGE, script: SCRIPT })
  const projectIn = (home: string) => join(home, "code", "shop")
  try {
    const app = await startTuiUat({
      scratchRoot, sourceProjectRoot: repository, cloneAuth: false, config: CONFIG,
      nonSecretEnv: { ...provider.environment, COLORTERM: "truecolor" },
      async prepareAccount({ home }) {
        await writeProfiles(home, PROFILES)
        await writeProject(projectIn(home), "main")
        await writePastChats(home, projectIn(home), PAST_CHATS)
      },
    })
    try {
      await scene({ app, provider, project: projectIn(app.sandbox.home) })
    } finally {
      await stopTuiUat(app.sandbox.root)
    }
  } finally {
    provider.stop()
  }
}
