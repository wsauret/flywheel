import { realpathSync } from "node:fs"
import { join } from "node:path"
import { Redacted } from "effect"
import { openContainedDirectory } from "../../../../../infra/platform/files/descriptor-directory.js"
import { SECRET_REPLACEMENT } from "../../../../../infra/redact-secrets.js"
import { commandEntry } from "../../connection/command-file.js"
import { below } from "../../connection/machine-paths.js"
import { fromAccessBytes, isolatedCredential } from "../../messages/access.js"

function installFile(home: string, workTree: string, path: string, content: string): boolean {
  try {
    const root = realpathSync(workTree)
    if (below(root, join(home, path))) return false
    const { parts, name } = commandEntry(path)
    const folder = openContainedDirectory(home, parts, { noFollowBase: true })
    try {
      if (below(root, join(folder.canonicalPath(), name))) return false
      if (path === ".aws/credentials" && folder.hasEntry("config")) return false
      return folder.createExclusive(name, content)
    } finally { folder.close() }
  } catch { return false }
}

/** Installs each credential independently in the machine user's home or the environment of command launches.
 *  Never replaces what setup left behind, follows links, or returns a decoder or file error to the caller. */
export function installHostAccess(bytes: Uint8Array, home: string, workTree: string) {
  const access = fromAccessBytes(bytes)
  if (!access) return { installed: false, environment: undefined, values: undefined }
  const { environment, files } = Redacted.value(access)
  const values = new Set(Object.values(environment))
  let installed = true
  for (const [path, content] of Object.entries(files)) {
    const aws = path === ".aws/credentials"
    const credential = aws ? undefined : isolatedCredential(content)
    if ((!aws && !credential) || !installFile(home, workTree, path, content)) {
      installed = false
      continue
    }
    values.add(content.trim())
    if (credential) values.add(Redacted.value(credential))
    else {
      for (const line of content.split("\n")) {
        const field = line.split(" = ")[1]
        if (field) values.add(field)
      }
    }
  }
  values.delete("")
  return { installed, environment: Redacted.make(environment), values: Redacted.make([...values]) }
}

/** Mask credential values at output egress, without changing the values seen by commands or their children. */
export function maskCredentials(text: string, values: Redacted.Redacted<readonly string[]> | undefined): string {
  if (!values) return text
  // Match the original text, not a previous replacement. Values can overlap or be part of the mask itself.
  let covered: Uint8Array | undefined
  for (const value of Redacted.value(values)) {
    for (let start = text.indexOf(value); start !== -1; start = text.indexOf(value, start + 1)) {
      covered ??= new Uint8Array(text.length)
      covered.fill(1, start, start + value.length)
    }
  }
  if (!covered) return text
  let output = ""
  let from = 0
  for (let start = covered.indexOf(1); start !== -1; start = covered.indexOf(1, from)) {
    output += text.slice(from, start) + SECRET_REPLACEMENT
    from = covered.indexOf(0, start)
    if (from === -1) return output
  }
  return output + text.slice(from)
}
