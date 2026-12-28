import { expect, test } from "bun:test"
import * as fs from "node:fs"

import type { StartupDirectories } from "../../../../../src/infra/platform/files/directory-authorities.js"
import { accountProjectDirectories } from "../../../../../src/infra/platform/files/directory-authorities.js"
import { asAsyncEventReadSurface } from "../../../../../src/infra/substrate/store/event-store-types.js"
import { createRuntimeEventStore } from "../../../../../src/infra/substrate/store/sqlite-event-store.js"
import { claimProjectServing, type ProjectServingClaim } from "../../../../../src/orchestration/app-service/runtime/project-serving-lane.js"
import { interruptOwedWork, readOwedWork } from "../../../../../src/orchestration/session/control/owed-work.js"
import { createSessionManager } from "../../../../../src/orchestration/session/manager.js"
import { prepareWorkspaceState } from "../../../../../src/orchestration/workspace-state/workspace-state.js"
import { accountAt, temporaryDirectories } from "../../../../helpers/directories.js"
import { recoverProject } from "../../../../helpers/project-recovery.js"
import { cutChat } from "../project-state/worker/_project-state-recovery-lane-fixture.js"
import { addChat, machine } from "./_place-fixture.js"

const temporaryDirectory = temporaryDirectories()

type OpenedStore = Awaited<ReturnType<typeof openStore>>

async function openStore(directories: StartupDirectories) {
  const { dbFile, generation } = prepareWorkspaceState(directories)
  const store = createRuntimeEventStore(dbFile)
  const manager = createSessionManager({ projectRoot: directories.projectRoot, stateDir: directories.stateDir, executionCwd: directories.executionCwd, store, writer: store })
  return {
    store, manager, directories, reader: asAsyncEventReadSurface(store),
    async [Symbol.asyncDispose]() {
      await store.close()
      generation.release()
    },
  }
}

/** Recovers what the last process left, as an open under `claim` does, and answers which chats go on. */
async function goesOn({ reader, store, directories }: OpenedStore, claim: ProjectServingClaim): Promise<(sessionId: string) => Promise<boolean>> {
  expect((await recoverProject({ directories, reader, writer: store }, claim.continues)).degraded).toEqual([])
  return async (sessionId) => await readOwedWork(reader, sessionId) !== undefined
}

/** A service opens the project, a person stops one of its two running chats, and the service is cut. */
async function cutService(directories: StartupDirectories) {
  const claim = await claimProjectServing(directories, "installed")
  await using opened = await openStore(directories)
  const { store, reader, manager } = opened
  const stopped = await cutChat(opened, "stopped")
  await recoverProject({ directories, reader, writer: store }, true)
  expect(await interruptOwedWork({ reader, writer: store, manager, id: stopped.sessionId, by: "person" })).toBeTrue()
  const cut = await cutChat(opened, "cut")
  // The marker of the open project stays, as after a kill.
  claim.leave({})
  claim.release()
  return { cut: cut.sessionId, stopped: stopped.sessionId }
}

test("a chat that was cut goes on by itself after the project's data moved, and one that a person stopped does not", async () => {
  const project = machine(temporaryDirectory("flywheel-cut-move-"))
  const { cut, stopped } = await cutService(accountProjectDirectories(accountAt(project.userDataRoot), project.root))
  project.choose()

  const { claim, directories } = await project.claim()

  expect<string>(directories.stateDir).toBe(project.entry())
  await using opened = await openStore(directories)
  const continued = await goesOn(opened, claim)
  expect([await continued(cut), await continued(stopped)]).toEqual([true, false])
  claim.release()
})

test("a chat that was cut in a second store goes on by itself after it joined, and one that a person stopped does not", async () => {
  const container = machine(temporaryDirectory("flywheel-cut-container-"), { earlierRelease: false })
  const { cut, stopped } = await cutService(accountProjectDirectories(accountAt(container.userDataRoot), container.root))
  const project = machine(temporaryDirectory("flywheel-cut-join-"))
  project.choose()
  await addChat(await project.open(), "ours", project.root)
  fs.cpSync(container.former, project.former, { recursive: true })

  const { claim, directories } = await project.claim()

  await using opened = await openStore(directories)
  const continued = await goesOn(opened, claim)
  expect([await continued(cut), await continued(stopped)]).toEqual([true, false])
  claim.release()
})
