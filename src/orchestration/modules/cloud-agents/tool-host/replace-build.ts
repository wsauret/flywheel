import { mkdir, rename, rm, symlink, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import type { OwnedCommandRunner } from "../../../../infra/owned-command.js"
import type { Request } from "../messages/messages.js"
import { download } from "./download.js"

/** The link beside the builds of a machine that names the one its starter runs. */
const CURRENT_BUILD = "current"
/** The exit with which a tool host asks its starter to run the current build again. */
const RESTART_EXIT = 75
const UNPACK_MS = 120_000

/** Puts the build at an address beside the running one and makes it current. The caller then ends this process
 *  (ARCH-TOOLS-093). A failure leaves the running build in place. */
export async function replaceBuild({ address, sha256, digest }: Pick<Extract<Request, { kind: "replace" }>, "address" | "sha256" | "digest">, { directory, run }: { readonly directory: string; readonly run: OwnedCommandRunner }): Promise<{ readonly restart: () => void }> {
  const archive = await download({ address, sha256 }, "The new tool host")
  const builds = dirname(directory)
  const target = join(builds, digest)
  const pending = join(builds, `.${digest}.pending`)
  await rm(pending, { recursive: true, force: true })
  await mkdir(pending, { recursive: true })
  const file = join(pending, "tool-host.tgz")
  await writeFile(file, archive)
  const unpacked = await run(["tar", "-xzf", file, "-C", pending], { timeoutMs: UNPACK_MS })
  if (unpacked.exitCode !== 0) throw new Error("The new tool host could not be unpacked.")
  await rm(file)
  await rm(target, { recursive: true, force: true })
  await rename(pending, target)
  const link = join(builds, `.${CURRENT_BUILD}.pending`)
  await rm(link, { force: true })
  await symlink(target, link)
  await rename(link, join(builds, CURRENT_BUILD))
  // The answer to the project's computer leaves before the process does.
  return { restart: () => { setTimeout(() => { process.exit(RESTART_EXIT) }, 200) } }
}
