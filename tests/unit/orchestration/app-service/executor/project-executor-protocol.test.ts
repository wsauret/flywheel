import { describe, expect, test } from "bun:test"
import { Redacted } from "effect"

import {
  createProjectExecutorAuthenticator,
  createProjectExecutorChannelSet,
  decodeProjectExecutorCommand,
  decodeProjectExecutorCredential,
  decodeProjectExecutorEvent,
  decodeProjectExecutorInitialization,
  encodeProjectExecutorCredential,
  encodeProjectExecutorInitialization,
  projectExecutorChannelLimits,
} from "../../../../../src/orchestration/app-service/executor/project-executor-protocol.js"
import { projectEntryDir } from "../../../../../src/infra/platform/files/project-state-directory.js"
import { endpointPair } from "../project-execution-channel-fixtures.js"
import { projectFolders } from "../../../../helpers/directories.js"

test("executor channels carry a whole bounded state page as one message and lifecycle has no run stub", () => {
  expect(projectExecutorChannelLimits("state")).toEqual({ maxFrameBytes: 1024 * 1024, maxMessageBytes: 64 * 1024 * 1024, maxQueuedBytes: 8 * 1024 * 1024 })
  expect(projectExecutorChannelLimits("output")).toEqual({ maxFrameBytes: 1024 * 1024, maxMessageBytes: 64 * 1024 * 1024, maxQueuedBytes: 4 * 1024 * 1024 })
  expect(decodeProjectExecutorCommand({ kind: "run", id: 1, sessionId: "s" })).toBeUndefined()
  expect(decodeProjectExecutorEvent({ kind: "failed", reason: "startup failed" })).toEqual({ kind: "failed", reason: "startup failed" })
})

test("executor readiness carries no model-resolution state", () => {
  expect(decodeProjectExecutorEvent({ kind: "ready" })).toEqual({ kind: "ready" })
  expect(decodeProjectExecutorEvent({ kind: "ready", chatDefault: null })).toBeUndefined()
})

test("executor start carries the account-retained chat default", () => {
  expect(decodeProjectExecutorCommand({
    kind: "start",
    chatDefault: { kind: "model", model: "openai/gpt-5", effort: "medium" },
  })).toEqual({
    kind: "start",
    chatDefault: { kind: "model", model: "openai/gpt-5", effort: "medium" },
  })
  expect(decodeProjectExecutorCommand({ kind: "start", chatDefault: { kind: "pending" } })).toEqual({ kind: "start", chatDefault: { kind: "pending" } })
  expect(decodeProjectExecutorCommand({ kind: "start" })).toBeUndefined()
})

test("replacement travels the lifecycle channel: the state down, blockers up", () => {
  const blocker = { projectRoot: "/a", projectLabel: "a", sessionId: "a-1", sessionTitle: "Ask", reason: "question" as const }
  expect(decodeProjectExecutorCommand({ kind: "blockers", id: 3 })).toEqual({ kind: "blockers", id: 3 })
  expect(decodeProjectExecutorCommand({ kind: "replacement", state: { kind: "requested", blockers: [blocker] } })).toEqual({ kind: "replacement", state: { kind: "requested", blockers: [blocker] } })
  expect(decodeProjectExecutorCommand({ kind: "replacement", state: { kind: "draining" } })).toEqual({ kind: "replacement", state: { kind: "draining" } })
  expect(decodeProjectExecutorCommand({ kind: "replacement", state: { kind: "requested" } })).toBeUndefined()
  expect(decodeProjectExecutorCommand({ kind: "status", id: 1 })).toBeUndefined()
  expect(decodeProjectExecutorEvent({ kind: "blockers", id: 3, blockers: [blocker] })).toEqual({ kind: "blockers", id: 3, blockers: [blocker] })
  expect(decodeProjectExecutorEvent({ kind: "blockers", blockers: [] })).toEqual({ kind: "blockers", blockers: [] })
  expect(decodeProjectExecutorEvent({ kind: "blockers", blockers: [{ ...blocker, reason: "sleeping" }] })).toBeUndefined()
  expect(decodeProjectExecutorEvent({ kind: "status", id: 1, hasLiveWork: false })).toBeUndefined()
  expect(decodeProjectExecutorEvent({ kind: "stopped" })).toEqual({ kind: "stopped" })
  expect(decodeProjectExecutorCommand({ kind: "continue_saved_work", id: 4 })).toEqual({ kind: "continue_saved_work", id: 4 })
  expect(decodeProjectExecutorEvent({ kind: "saved_work_continued", id: 4, pending: 2, at: null, next: 3_000 })).toEqual({ kind: "saved_work_continued", id: 4, pending: 2, at: null, next: 3_000 })
  expect(decodeProjectExecutorEvent({ kind: "saved_work_continued", id: 4, pending: -1, at: null, next: null })).toBeUndefined()
})

function initialization(auth: ReturnType<typeof createProjectExecutorAuthenticator>, control: ReturnType<typeof auth.issue>["credential"]) {
  return {
    projectId: "project-a",
    projectLabel: "project-a",
    addressName: "/project-a",
    generation: 7,
    workerUrl: "worker.ts",
    allowPersistentProcesses: false,
    heartbeatIntervalMs: 100,
    accountPid: 4_242,
    directories: {
      userDataRoot: "/user",
      accountHome: "/account",
      ...projectFolders("/project"),
      executionCwd: "/project",
    },
    endpoints: {
      control: "/control",
      state: "/state",
      output: "/output",
      lifecycle: "/lifecycle",
    },
    credentials: {
      control,
      state: auth.issue("state").credential,
      output: auth.issue("output").credential,
      lifecycle: auth.issue("lifecycle").credential,
    },
  }
}

describe("project executor authentication", () => {
  test("round-trips redacted credentials and requires a positive heartbeat period at initialization", () => {
    const auth = createProjectExecutorAuthenticator({ projectId: "project-a", generation: 7 })
    const credential = auth.issue("control")
    expect(String(credential.credential)).toBe("<redacted>")

    const socketDto = encodeProjectExecutorCredential(credential)
    expect(typeof socketDto.credential).toBe("string")
    const decodedCredential = decodeProjectExecutorCredential(socketDto)
    expect(decodedCredential && Redacted.value(decodedCredential.credential)).toEqual(Redacted.value(credential.credential))

    const runtimeInit = initialization(auth, credential.credential)
    const initDto = encodeProjectExecutorInitialization(runtimeInit)
    expect(typeof initDto.credentials.control).toBe("string")
    const decodedInit = decodeProjectExecutorInitialization(initDto)
    expect(decodedInit && String(decodedInit.credentials.control)).toBe("<redacted>")
    expect(decodedInit && Redacted.value(decodedInit.credentials.control)).toEqual(Redacted.value(runtimeInit.credentials.control))
    expect(decodedInit?.heartbeatIntervalMs).toBe(100)
    const settingsDir = projectEntryDir("/home/person/.flywheel", "app-1")
    const withSettings = encodeProjectExecutorInitialization({ ...runtimeInit, directories: { ...runtimeInit.directories, settingsDir } })
    expect(decodeProjectExecutorInitialization(withSettings)?.directories.settingsDir).toBe(settingsDir)
    const { heartbeatIntervalMs: _period, ...withoutPeriod } = initDto
    expect(decodeProjectExecutorInitialization(withoutPeriod)).toBeUndefined()
    expect(decodeProjectExecutorInitialization({ ...initDto, heartbeatIntervalMs: 0 })).toBeUndefined()
  })

  test("allows reattachment within a generation and rejects cross-project and revoked credentials", () => {
    const auth = createProjectExecutorAuthenticator({ projectId: "project-a", generation: 7 })
    const credential = auth.issue("control")

    expect(auth.accept({ ...credential, projectId: "project-b" })).toBe(false)
    expect(auth.accept(credential)).toBe(true)
    // The same secret admits a reattached channel within the generation.
    expect(auth.accept(credential)).toBe(true)
    auth.revoke()
    expect(auth.accept(credential)).toBe(false)
  })
})

describe("project executor channel isolation", () => {
  test("delivers control and lifecycle messages during an output burst", async () => {
    const [ownerControl, executorControl] = endpointPair()
    const [ownerOutput, executorOutput] = endpointPair()
    const [ownerLifecycle, executorLifecycle] = endpointPair()
    const [ownerState, executorState] = endpointPair()
    const owner = { control: ownerControl, output: ownerOutput, lifecycle: ownerLifecycle, state: ownerState }
    const executor = { control: executorControl, output: executorOutput, lifecycle: executorLifecycle, state: executorState }
    const channels = createProjectExecutorChannelSet(owner)
    const control = Promise.withResolvers<void>()
    const lifecycle = Promise.withResolvers<void>()
    channels.control.onMessage(() => { control.resolve() })
    channels.lifecycle.onMessage(() => { lifecycle.resolve() })

    const outputWrites: Promise<void>[] = []
    for (let index = 0; index < 1_000; index++) outputWrites.push(executor.output.send({ index }))
    await executor.control.send({ kind: "stop" })
    await executor.lifecycle.send({ kind: "settled" })
    await Promise.all(outputWrites)
    await Promise.all([control.promise, lifecycle.promise])
    await channels.close("done")
    executor.control.close("done")
    executor.output.close("done")
    executor.lifecycle.close("done")
    executor.state.close("done")
  })

  test("settles every endpoint when one channel is lost", async () => {
    const [ownerControl, executorControl] = endpointPair()
    const [ownerOutput, executorOutput] = endpointPair()
    const [ownerLifecycle, executorLifecycle] = endpointPair()
    const [ownerState, executorState] = endpointPair()
    const owner = { control: ownerControl, output: ownerOutput, lifecycle: ownerLifecycle, state: ownerState }
    const executor = { control: executorControl, output: executorOutput, lifecycle: executorLifecycle, state: executorState }
    const channels = createProjectExecutorChannelSet(owner)
    executor.state.close("lost")
    await channels.closed
    await expect(channels.control.send({ kind: "late" })).rejects.toThrow()
    executor.control.close("done")
    executor.output.close("done")
    executor.lifecycle.close("done")
    executor.state.close("done")
  })
})
