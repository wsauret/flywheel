import { expect, it } from "bun:test"
import { mkdirSync, renameSync } from "node:fs"
import { join } from "node:path"
import { canonicalDirectory } from "../../../src/infra/platform/files/directory-authorities"
import { recordedProjects } from "../../../src/infra/projects/project-records"
import { createAccountProjectRegistry } from "../../../src/orchestration/app-service/account/account-project-registry"
import { accountAt, temporaryDirectories } from "../../helpers/directories"

const temporary = temporaryDirectories()

/** Runs `operation` on the registry of another process. */
async function inChild(userDataRoot: string, operation: string): Promise<void> {
  const moduleUrl = new URL("../../../src/orchestration/app-service/account/account-project-registry.ts", import.meta.url).href
  const child = Bun.spawn([process.execPath, "-e", `
    const { createAccountProjectRegistry } = await import(${JSON.stringify(moduleUrl)});
    const registry = createAccountProjectRegistry(${JSON.stringify(accountAt(userDataRoot))});
    ${operation};
    await registry.dispose();
  `], { windowsHide: true, stdout: "inherit", stderr: "inherit" })
  expect(await child.exited).toBe(0)
}

async function waitFor(check: () => boolean): Promise<void> {
  // The operating system can hold a change back for more than a second.
  for (let attempt = 0; attempt < 1_000; attempt++) {
    if (check()) return
    await Bun.sleep(10)
  }
  throw new Error("The registry did not see what the other process recorded")
}

it("shows what another process records, renames, and forgets, and lists nothing from the disk again", async () => {
  const root = canonicalDirectory(temporary("flywheel-account-projects-"), "test directory")
  const userDataRoot = join(root, "account")
  const first = join(root, "first")
  mkdirSync(first)
  await using cleanup = new AsyncDisposableStack()
  const projects = createAccountProjectRegistry(accountAt(userDataRoot))
  cleanup.defer(() => projects.dispose())
  const heard = new Set<string>()
  projects.watch((id) => { heard.add(id) })

  await inChild(userDataRoot, `registry.record({ projectRoot: ${JSON.stringify(first)}, label: "Child" })`)
  await waitFor(() => projects.list().length === 1)
  const id = projects.list()[0]!.id
  expect(projects.read(id)).toMatchObject({ projectRoot: first, label: "Child" })

  renameSync(first, join(root, "renamed"))
  await inChild(userDataRoot, `registry.open(${JSON.stringify(join(root, "renamed"))})`)
  await waitFor(() => projects.isAt(id, join(root, "renamed")))

  await inChild(userDataRoot, `registry.forget(${JSON.stringify(id)})`)
  await waitFor(() => projects.list().length === 0)
  expect([...heard]).toEqual([id])
}, 30_000)

it("gives a new folder one entry when several processes open it at once", async () => {
  const root = canonicalDirectory(temporary("flywheel-account-projects-"), "test directory")
  const userDataRoot = join(root, "account")
  for (let round = 0; round < 3; round += 1) {
    const project = join(root, `new-${round}`)
    mkdirSync(project)
    await Promise.all(Array.from({ length: 6 }, () => inChild(userDataRoot, `registry.open(${JSON.stringify(project)})`)))
    expect(recordedProjects(userDataRoot).filter((recorded) => recorded.root === project)).toHaveLength(1)
  }
  expect(recordedProjects(userDataRoot)).toHaveLength(3)
}, 30_000)
