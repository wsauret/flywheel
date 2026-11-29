import { describe, expect, test } from "bun:test"

import { GATE_HOOK_DEADLINE_MS, GATE_HOOK_TIMEOUT_SECONDS } from "../../../../../../src/infra/providers/antigravity-gate-hook.js"
import { executableRoleCommand } from "../../../../../../src/infra/platform/cli-subprocess.js"
import { EXECUTABLE_ROLES } from "../../../../../../src/infra/platform/executable-roles.js"
import { gateHookCommand, loginGateHookHandler } from "../../../../../../src/orchestration/modules/provider-google-antigravity/engine/hook-command.js"

describe("gate hook command", () => {
  test("runs the running executable's gate role with the address and gate id after it", () => {
    const command = gateHookCommand({ address: "/run/fw-agy-501/gate.sock", loginGateId: "gate-1" })

    expect(command).toBe(gateHookCommand({ address: "/run/fw-agy-501/gate.sock", loginGateId: "gate-1", entry: executableRoleCommand(EXECUTABLE_ROLES.antigravityGate) }))
    expect(command).toStartWith(process.execPath)
    expect(command).toEndWith(`${EXECUTABLE_ROLES.antigravityGate} /run/fw-agy-501/gate.sock gate-1`)
  })

  // The spike ran agy 1.5.14 with these exact hook commands on macOS, Linux, and Windows: each engine's hook ran the
  // command of its own environment, so two engines on one home reached two gates.
  test("the login's hook runs the command that the engine's environment holds, on each platform's hook shell", () => {
    expect(loginGateHookHandler("linux")).toEqual({ type: "command", command: `eval "$FLYWHEEL_AGY_GATE_HOOK"`, timeout: GATE_HOOK_TIMEOUT_SECONDS })
    expect(loginGateHookHandler("darwin")).toEqual(loginGateHookHandler("linux"))
    expect(loginGateHookHandler("win32")).toEqual({ type: "command", command: "%FLYWHEEL_AGY_GATE_HOOK%", timeout: GATE_HOOK_TIMEOUT_SECONDS })
  })

  // A killed hook lets the step proceed, so the client must print terminate
  // before the engine's timeout, also after a cold start of the executable,
  // which took 1.9 s for the first call of a new compiled binary.
  test("the client deadline ends inside the hook timeout with room to start", () => {
    const startMarginMs = 3_000
    expect(GATE_HOOK_DEADLINE_MS + startMarginMs).toBeLessThan(GATE_HOOK_TIMEOUT_SECONDS * 1_000)
  })

  // A scratch probe ran this exact string through `sh -c` and received the
  // argument vector back unchanged; unit tests launch no shell.
  test("the POSIX form single-quotes words with shell syntax and escapes their quotes", () => {
    const command = gateHookCommand({
      address: "/scratch/it's a dir/gate $HOME `x` \"q\".sock",
      loginGateId: "gate-1",
      entry: ["/opt/it's a dir/print argv", EXECUTABLE_ROLES.antigravityGate],
      platform: "darwin",
    })

    expect(command).toBe("'/opt/it'\\''s a dir/print argv' --internal-role=antigravity-gate '/scratch/it'\\''s a dir/gate $HOME `x` \"q\".sock' gate-1")
  })

  test("the Windows form quotes only the words that need it", () => {
    const command = gateHookCommand({
      address: String.raw`\\.\pipe\fw-agy-1000`,
      loginGateId: "gate-1",
      entry: [String.raw`C:\Users\Ada Lovelace\AppData\Local\flywheel\flywheel.exe`, EXECUTABLE_ROLES.antigravityGate],
      platform: "win32",
    })

    expect(command).toBe(String.raw`"C:\Users\Ada Lovelace\AppData\Local\flywheel\flywheel.exe" --internal-role=antigravity-gate \\.\pipe\fw-agy-1000 gate-1`)
  })

  // agy 1.5.14 on Windows started a hook from the folder `P 100% x!y` with
  // its argument vector intact.
  test("the Windows form carries a lone percent sign and exclamation mark", () => {
    const command = gateHookCommand({
      address: String.raw`\\.\pipe\fw-agy-1000`,
      loginGateId: "gate-1",
      entry: [String.raw`C:\P 100% x!y\flywheel.exe`, EXECUTABLE_ROLES.antigravityGate],
      platform: "win32",
    })

    expect(command).toBe(String.raw`"C:\P 100% x!y\flywheel.exe" --internal-role=antigravity-gate \\.\pipe\fw-agy-1000 gate-1`)
  })

  test.each([
    ["a variable reference", String.raw`C:\Users\%USERNAME%\flywheel.exe`],
    ["a delayed variable reference", String.raw`C:\Users\!USERNAME!\flywheel.exe`],
    ["a double quote", String.raw`C:\Users\a"b\flywheel.exe`],
  ])("the Windows form refuses %s, which cmd.exe changes", (_name, executable) => {
    expect(() => gateHookCommand({
      address: String.raw`\\.\pipe\fw-agy-1000`,
      loginGateId: "gate-1",
      entry: [executable, EXECUTABLE_ROLES.antigravityGate],
      platform: "win32",
    })).toThrow("cannot carry")
  })

  test("the Windows form refuses percent signs of two words that pair into a variable reference", () => {
    expect(() => gateHookCommand({
      address: String.raw`\\.\pipe\fw-agy-%x`,
      loginGateId: "y%",
      entry: [String.raw`C:\flywheel\flywheel.exe`, EXECUTABLE_ROLES.antigravityGate],
      platform: "win32",
    })).toThrow("cmd.exe expands")
  })
})
