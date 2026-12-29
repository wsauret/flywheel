import { afterEach } from "bun:test"
import { mkdirSync } from "node:fs"
import { join } from "node:path"

import { canonicalDirectory } from "../../../../../src/infra/platform/files/directory-authorities"
import { createAccountProjectRegistry } from "../../../../../src/orchestration/app-service/account/account-project-registry"
import { accountAt, temporaryDirectories } from "../../../../helpers/directories"

export type Registry = ReturnType<typeof createAccountProjectRegistry>

/** Call once per test file to dispose its registries before removing their folders. */
export function projectRegistryFixtures() {
  const temporaryDirectory = temporaryDirectories()
  const registries: Registry[] = []

  afterEach(async () => {
    await Promise.all(registries.splice(0).map((item) => item.dispose()))
  })

  function fixture() {
    const root = canonicalDirectory(temporaryDirectory("flywheel-account-projects-"), "test directory")
    const folder = (name: string): string => {
      const path = join(root, name)
      mkdirSync(path)
      return path
    }
    return { root, userDataRoot: join(root, "account"), folder, firstProject: folder("first"), secondProject: folder("second") }
  }

  /** The registry of one service. A second one in a test stands for another process: they share only the disk. */
  function registry(userDataRoot: string, now?: () => number, lane?: "installed" | "dev"): Registry {
    const value = createAccountProjectRegistry({ ...accountAt(userDataRoot), now, lane })
    registries.push(value)
    return value
  }

  return { fixture, registry, registries }
}
