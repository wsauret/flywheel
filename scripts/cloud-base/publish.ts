import { join } from "node:path"
import { writeFileAtomic } from "../../src/infra/platform/files/atomic-write.js"
import { OFFICIAL_RELEASE_REPOSITORY } from "../release-contract.js"

export const PIN_FILE = "src/orchestration/modules/cloud-agents/image/cloud-base.json"

function github(args: string[]): string {
  const result = Bun.spawnSync(["gh", ...args], { stdout: "pipe", stderr: "inherit", windowsHide: true })
  if (result.exitCode !== 0) throw new Error(`gh ${args.join(" ")} failed`)
  return result.stdout.toString()
}

/** Dispatch the official ARM build and replace only its pin under root. A failed run or invalid result leaves the old pin intact. */
export function publishCloudBase(root: string, gh = github): void {
  const repo = ["--repo", OFFICIAL_RELEASE_REPOSITORY]
  const url = gh(["workflow", "run", "cloud-base.yml", "--ref", "main", ...repo]).trim()
  const prefix = `https://github.com/${OFFICIAL_RELEASE_REPOSITORY}/actions/runs/`
  const id = url.slice(prefix.length)
  if (!url.startsWith(prefix) || !/^\d+$/.test(id)) throw new Error("Expected the cloud base run URL from gh workflow run")
  console.log(`Waiting for ${url}`)
  gh(["run", "watch", id, "--exit-status", ...repo])
  const log = gh(["run", "view", id, "--log", ...repo])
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
