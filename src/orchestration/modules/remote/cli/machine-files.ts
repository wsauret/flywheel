import { Option, Redacted, Schema } from "effect"
import { randomUUID } from "node:crypto"
import { basename, dirname, join, parse, posix, relative, sep } from "node:path"

import { withContainedDirectory } from "../../../../infra/platform/files/descriptor-directory.js"
import type { ContainedDirectory } from "../../../../infra/platform/files/descriptor-directory/descriptor-directory-contract.js"
import type { StartupDirectories } from "../../../../infra/platform/files/directory-authorities.js"
import { memoryFiles } from "../../../../infra/platform/files/paths.js"
import { directoryComponents, readFileUnder } from "../../../../infra/platform/files/write-file-under.js"
import { isAbsentPath, readSkillPackageBytes, withSkillRoot } from "../../../../workflows/skills/skill-context.js"
import { SKILL_LIMITS } from "../../../../workflows/skills/skill-schema.js"
import { skillStoreRoots } from "../../../../workflows/skills/skills.js"
import type { MachineSetupHost } from "../../../module-contract/cli-contribution.js"

// One private SSH input per consent. Keep package boundaries so a second run
// never mixes local resources with a different version on the machine.
const Bytes = Schema.RedactedFromValue(Schema.Uint8ArrayFromBase64)
const Item = Schema.Union([
  Schema.Struct({ path: Schema.String, data: Bytes }),
  Schema.Struct({ path: Schema.String, files: Schema.Record(Schema.String, Schema.Struct({ data: Bytes, executable: Schema.Boolean })) }),
])
export type SetupFile = typeof Item.Type
const Transfer = Schema.fromJsonString(Schema.Array(Item))

/** Sends only the items the person approved. Never surface a decoder error:
 *  schema errors can quote the bytes that did not decode. */
export async function sendSetupFiles(host: MachineSetupHost, items: readonly SetupFile[]): Promise<void> {
  if (items.length === 0) return
  const stdin = Redacted.make(new TextEncoder().encode(Schema.encodeSync(Transfer)(items)))
  const run = await host.start('"$HOME/.local/bin/flywheel" remote machines setup --receive-files', { output: host.print, say: () => {} }, stdin)
  try {
    if (await run.exited !== 0) host.error("The machine could not receive the files. Run setup again to send the missing files.")
  } finally {
    await run.end()
  }
}

async function writeNew(directory: ContainedDirectory, name: string, data: Redacted.Redacted<Uint8Array>, executable = false) {
  const bytes = Redacted.value(data)
  await directory.writeStreamExclusive(name, [bytes], { maxBytes: bytes.length, mode: executable ? 0o700 : 0o600 })
}

/** The receiving command runs as the SSH user. Refuse links in the checkout,
 *  keep existing entries and publish each skill as one complete directory. */
export async function receiveSetupFiles(input: Uint8Array, print: (line: string) => void): Promise<void> {
  const decoded = Schema.decodeUnknownOption(Transfer)(new TextDecoder().decode(input))
  if (Option.isNone(decoded)) throw new Error("The file transfer is incomplete or unreadable.")
  for (const item of decoded.value) {
    const { root } = parse(item.path)
    const name = basename(item.path)
    try {
      const dirs = relative(root, dirname(item.path)).split(sep).filter(Boolean)
      const result = await withContainedDirectory(root, dirs, {}, async (parent) => {
        if (parent.hasEntry(name)) return "kept the existing copy"
        if ("data" in item) {
          await writeNew(parent, name, item.data)
        } else {
          const pending = `.setup-${randomUUID()}`
          try {
            for (const [path, { data, executable }] of Object.entries(item.files)) {
              const directory = [...dirs, pending, ...directoryComponents(posix.dirname(path))]
              await withContainedDirectory(root, directory, {}, (dir) => writeNew(dir, posix.basename(path), data, executable))
            }
            parent.renameInto(pending, parent, name)
          } catch (cause) {
            parent.removeTree(pending)
            throw cause
          }
        }
        return "copied"
      })
      print(`${item.path}: ${result}.`)
    } catch {
      print(`${item.path}: could not copy. Check the directory and its permissions.`)
    }
  }
}

/** Reads the same skill packages Flywheel admits, including archived packages,
 *  plus the two current memory files. No store or history travels with them. */
export function flywheelFiles(directories: StartupDirectories, home: string, project: string | undefined, error: (line: string) => void): SetupFile[] {
  const items: SetupFile[] = []
  for (const store of skillStoreRoots(directories)) {
    const local = store.reach === "project" ? directories.projectRoot : directories.accountHome
    const destination = store.reach === "project" ? project : home
    if (destination === undefined) continue
    for (const dir of [store.dir, join(store.dir, ".archive")]) {
      try {
        withSkillRoot(dir, (root) => {
          for (const name of root.listPackageDirs(SKILL_LIMITS.packages)) {
            try {
              const binding = root.bindPackage(name)
              if (binding === undefined) continue
              const skill = readSkillPackageBytes(binding, "external")
              if (!skill) continue
              const files = Object.fromEntries([...skill].map(([path, { content, executable }]) => [path, { data: Redacted.make(content), executable }]))
              items.push({ path: join(destination, relative(local, dir), name), files })
            } catch {
              error(`${join(dir, name)}: could not read the skill.`)
            }
          }
        })
      } catch (cause) {
        if (!isAbsentPath(cause)) error(`${dir}: could not read skills.`)
      }
    }
  }
  for (const [local, destination, path] of [[directories.accountHome, home, memoryFiles.global], [directories.projectRoot, project, memoryFiles.project]] as const) {
    if (destination === undefined) continue
    try {
      const bytes = readFileUnder(local, path, { maxBytes: Number.MAX_SAFE_INTEGER })
      if (bytes !== undefined) items.push({ path: join(destination, path), data: Redacted.make(bytes) })
    } catch {
      error(`${join(local, path)}: could not read memory.`)
    }
  }
  return items
}
