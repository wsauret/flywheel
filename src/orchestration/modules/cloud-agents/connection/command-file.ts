import type { ContainedDirectory } from "../../../../infra/platform/files/descriptor-directory/descriptor-directory-contract.js"
import { openExistingContainedDirectory } from "../../../../infra/platform/files/descriptor-directory.js"

/** Split a wire path for a descriptor-relative operation on either computer. */
export function commandEntry(path: string) {
  const parts = path.split("/")
  const name = parts.pop()
  if (!name) throw new Error("A command file needs a name.")
  return { parts, name }
}

/** One regular file in a command's folder or the agent's work tree, never a link. A missing file, an unsafe
 *  component, or a file over the remaining budget rejects the whole transfer. */
export function commandFile(root: string | ContainedDirectory, path: string, maxBytes: number): Buffer {
  const { parts, name } = commandEntry(path)
  using opened = new DisposableStack()
  let parent: ContainedDirectory | undefined
  if (typeof root === "string") {
    parent = opened.adopt(openExistingContainedDirectory(root, parts, { noFollowBase: true }), dir => dir?.close())
  } else {
    parent = root
    for (const part of parts) {
      parent = opened.adopt(parent.openExistingChild(part), dir => dir?.close())
      if (!parent) break
    }
  }
  const file = parent?.readOwnedFile(name, maxBytes)
  if (!file) throw new Error(`${path} does not exist.`)
  if (file.linkCount !== 1) throw new Error(`${path} is a hard link.`)
  return file.content
}
