import { describe, expect, test } from "bun:test"
import { mkdirSync, readdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { RouteUnavailableError } from "../../../../../../src/orchestration/agent-runtime/llm/errors.js"
import { launchEngine } from "../../../../../../src/orchestration/modules/provider-google-antigravity/engine/engine-process.js"
import { temporaryDirectories } from "../../../../../helpers/directories.js"

const temporaryDirectory = temporaryDirectories()

describe("an engine launch", () => {
  test("a login directory that was removed fails as an engine that cannot start, so the walk fails over at once", async () => {
    const loginDir = join(temporaryDirectory("flywheel-antigravity-launch-"), "removed")
    let spawned = 0
    const launch = launchEngine({
      loginDir,
      launcher: { spawnOwned: () => { spawned += 1; return Promise.reject(new Error("no engine runs in this test")) } },
      host: { account: { home: "/scratch/home", user: "person" }, platform: process.platform, hostEnvironment: {} },
      gateHookCommand: "/opt/flywheel/flywheel --internal-role=antigravity-gate /run/gate.sock gate",
      toolListener: { register: () => { throw new Error("no tool path in this test") }, unregister: () => {} },
      tools: [],
      clientInfo: { name: "flywheel", version: "0.0.0-test" },
    })
    expect(launch).rejects.toMatchObject({ name: "EngineUnavailableError", reason: "launch-failed" })
    expect(await launch.catch((error: unknown) => error)).toBeInstanceOf(RouteUnavailableError)
    expect(spawned).toBe(0)
  })

  test.each([
    ["shares it, and goes on to prepare the login", { shares: true }, { reason: "launch-failed", ran: 1 }],
    ["is of an earlier release that does not share it, and is refused as login-in-use before it writes any file of the login or runs anything", {}, { reason: "login-in-use", ran: 0 }],
  ])("on a login that another live Flywheel process serves, a launch beside a process that %s", async (_name, sharing, expected) => {
    const loginDir = temporaryDirectory("flywheel-antigravity-launch-")
    // The test runner that started this process is alive and is not this process: it serves the login.
    mkdirSync(join(loginDir, "processes"), { recursive: true })
    writeFileSync(join(loginDir, "processes", "other.json"), JSON.stringify({ pid: process.ppid, ...sharing, pendingOpens: 0, sessions: [] }))
    let ran = 0
    const launch = launchEngine({
      loginDir,
      // The first run of a launch is the `git init` of the login's workspace.
      launcher: { spawnOwned: () => { ran += 1; return Promise.reject(new Error("no engine runs in this test")) } },
      host: { account: { home: "/scratch/home", user: "person" }, platform: process.platform, hostEnvironment: {} },
      gateHookCommand: "/opt/flywheel/flywheel --internal-role=antigravity-gate /run/gate.sock gate",
      toolListener: { register: () => { throw new Error("no tool path in this test") }, unregister: () => {} },
      tools: [],
      clientInfo: { name: "flywheel", version: "0.0.0-test" },
    })
    await expect(launch).rejects.toMatchObject({ name: "EngineUnavailableError", reason: expected.reason })
    expect(ran).toBe(expected.ran)
    if (expected.ran === 0) expect(readdirSync(loginDir, { recursive: true }).toSorted()).toEqual(["processes", join("processes", "other.json")])
  })
})
