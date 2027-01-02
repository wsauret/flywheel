import { lstat, readFile, realpath } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { decodeGitDirectory } from "../../../infra/platform/git-metadata.js"
import { generationOf } from "./facts.js"
import type { ReviewSource } from "./ownership.js"

/** A branch and a path can both be reused. Bind the claim to the linked
 *  registration and the link that Git created for that incarnation. */
export async function checkoutGeneration(checkout: string, commonDir: string): Promise<string> {
  const entry = join(checkout, ".git")
  const link = await lstat(entry, { bigint: true })
  if (!link.isFile()) throw new Error("Not a linked checkout")
  const path = decodeGitDirectory(entry, await readFile(entry, "utf8"))
  if (!path) throw new Error("No registration")
  const gitDir = await realpath(path)
  if (dirname(gitDir) !== join(commonDir, "worktrees")) throw new Error("Foreign registration")
  const common = resolve(gitDir, (await readFile(join(gitDir, "commondir"), "utf8")).trimEnd())
  if (await realpath(common) !== commonDir) throw new Error("Different repository")
  const registered = resolve(gitDir, (await readFile(join(gitDir, "gitdir"), "utf8")).trimEnd())
  if (await realpath(registered) !== entry) throw new Error("Different checkout")
  const identity = [entry, gitDir, link.dev, link.ino, link.birthtimeNs, link.ctimeNs].join("\0")
  return new Bun.CryptoHasher("sha256").update(identity).digest("hex")
}

/** Only a live registration can supply uncommitted work. A missing or
 *  replaced checkout does not invalidate the recorded commits. */
export async function sameGeneration(source: Pick<ReviewSource, "id" | "checkout" | "commonDir">): Promise<boolean> {
  return checkoutGeneration(source.checkout, source.commonDir).then(id => generationOf(source) === id, () => false)
}
