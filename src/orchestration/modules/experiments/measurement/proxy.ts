import { realpath } from "node:fs/promises"
import { isAbsolute, relative, resolve, sep } from "node:path"
import type { OwnedCommandRunner } from "../../../../infra/owned-command.js"
import { runExperimentCommands } from "./experiment-command-runner.js"

/** The agent's own fast screening measure. Its files live outside the
 *  measured tree, so no settlement commits, restores, or cleans them. */
export interface ExperimentProxy {
  readonly command: string
  readonly files: readonly string[]
}

const PROXY_TIMEOUT_SECONDS = 600

/** The identity of a proxy: a hash of its command and of the canonical path
 *  and content of each file it names, so any change to the proxy changes it.
 *  Refuses a file that is missing or that lies inside the measured tree. */
export async function experimentProxyIdentity(proxy: ExperimentProxy, workDir: string, run: OwnedCommandRunner): Promise<string> {
  const hasher = new Bun.CryptoHasher("sha256").update(proxy.command).update("\0")
  const root = await realpath(workDir)
  const paths: string[] = []
  for (const file of proxy.files) {
    const path = await realpath(resolve(workDir, file)).catch(() => {
      throw new Error(`Proxy file ${file} does not exist.`)
    })
    await requireOutsideMeasuredTree(path, root, run)
    paths.push(path)
  }
  for (const path of paths.sort()) {
    hasher.update(path).update("\0").update(new Uint8Array(await Bun.file(path).arrayBuffer())).update("\0")
  }
  return hasher.digest("hex").slice(0, 16)
}

/** A settlement commits, restores, and cleans only the measured tree: the
 *  worktree's paths that the committed ignore rules do not exclude. A path
 *  that only an uncommitted ignore rule excludes is inside it, because a
 *  discard restores that rule before `git clean` removes untracked files. */
async function requireOutsideMeasuredTree(path: string, root: string, run: OwnedCommandRunner): Promise<void> {
  const inside = relative(root, path)
  if (inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) return
  const ignored = await run(["git", "-C", root, "check-ignore", "-q", "--", inside])
  const changedRules = await run(["git", "-C", root, "status", "--porcelain", "--untracked-files=all", "--", ":(glob)**/.gitignore"])
  if (ignored.exitCode === 0 && changedRules.exitCode === 0 && changedRules.stdout.trim().length === 0) return
  throw new Error(`Proxy file ${path} is inside the measured tree. Keep proxy files outside the experiment worktree, or in a path that a committed .gitignore rule excludes, so a settlement never commits or removes them.`)
}

type ProxyMeasurement = { readonly value: number } | { readonly failure: string }

/** Runs the proxy command in `cwd`, the tree it screens, and reads the
 *  primary METRIC line from its output. */
export async function measureExperimentProxy(input: {
  readonly platform: NodeJS.Platform
  readonly cwd: string
  readonly command: string
  readonly metricName: string
  readonly run: OwnedCommandRunner
  /** Ends the running command when it aborts. */
  readonly signal?: AbortSignal | undefined
}): Promise<ProxyMeasurement> {
  const result = await runExperimentCommands({
    platform: input.platform,
    cwd: input.cwd,
    measureCommand: input.command,
    checksCommand: null,
    timeoutSeconds: PROXY_TIMEOUT_SECONDS,
    run: input.run,
    ...(input.signal ? { signal: input.signal } : {}),
  })
  const value = result.metrics[input.metricName]
  if (result.status === "passed" && value !== undefined) return { value }
  if (result.status === "passed") return { failure: `the proxy did not emit METRIC ${input.metricName}` }
  return { failure: result.modelOutput || "the proxy command failed" }
}
