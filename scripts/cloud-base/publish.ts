import { join } from "node:path"
import { writeFileAtomic } from "../../src/infra/platform/files/atomic-write.js"
import { github, OFFICIAL_REPOSITORY_OPTIONS, runWorkflow, type GitHubCli } from "../github-workflow.js"

export const PIN_FILE = "src/orchestration/modules/cloud-agents/image/cloud-base.json"

/** Dispatch the official ARM build and replace only its pin under root. A failed run or invalid result leaves the old pin intact. */
export function publishCloudBase(root: string, gh: GitHubCli = github): void {
  const { id, url } = runWorkflow("cloud-base.yml", {}, gh)
  const log = gh(["run", "view", id, "--log", ...OFFICIAL_REPOSITORY_OPTIONS])
  // The runner also prints the shell source, where the marker follows a quote, not whitespace.
  const results = [...log.matchAll(/(?:^|\s)FLYWHEEL_CLOUD_BASE (.*)$/gm)]
  const [image, runtime, digest, extra] = results[0]?.[1]?.split(" ") ?? []
  if (results.length !== 1 || !image || !/^ghcr\.io\/wsauret\/flywheel-cloud-base@sha256:[a-f0-9]{64}$/.test(image)
    || runtime !== Bun.version || !digest || !/^[a-f0-9]{16}$/.test(digest) || extra !== undefined) {
    throw new Error(`Expected one cloud base result for Bun ${Bun.version} from ${url}`)
  }
  writeFileAtomic(join(root, PIN_FILE), `${JSON.stringify({ image, runtime, digest }, null, 2)}\n`)
  console.log(`Pinned ${image} in ${PIN_FILE}`)
}

if (import.meta.main) publishCloudBase(join(import.meta.dir, "../.."))
