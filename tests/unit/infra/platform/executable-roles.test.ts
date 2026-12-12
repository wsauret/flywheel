import { expect, test } from "bun:test"
import { BROWSER_HANDOFF_VARIABLE, EXECUTABLE_ROLES, executableEntry, internalExecutableRole } from "../../../../src/infra/platform/executable-roles.js"

test("selects every internal role independently of cwd and user arguments", () => {
  for (const role of Object.values(EXECUTABLE_ROLES)) {
    expect(internalExecutableRole(["flywheel", role])).toBe(role)
    expect(internalExecutableRole(["bun", "/$bunfs/root/flywheel", role, "--", EXECUTABLE_ROLES.guardian])).toBe(role)
    expect(internalExecutableRole(["bun", "B:/~BUN/root/flywheel", role])).toBe(role)
  }
  expect(internalExecutableRole(["flywheel", "serve"])).toBeUndefined()
  expect(internalExecutableRole(["flywheel", "--internal-role=project-executor"])).toBe(EXECUTABLE_ROLES.projectExecutor)
})

test("a role marker wins over the browser handoff variable, which the login's command supervisor carries", () => {
  const handoff = { [BROWSER_HANDOFF_VARIABLE]: "C:\\Temp\\browser.url" }
  expect(executableEntry(["flywheel", EXECUTABLE_ROLES.commandSupervisor], handoff)).toBe(EXECUTABLE_ROLES.commandSupervisor)
  expect(executableEntry(["flywheel", "https://claude.com/cai/oauth/authorize?a=1&b=2"], handoff)).toBe("browser-handoff")
  expect(executableEntry(["flywheel", "https://claude.com/"], {})).toBeUndefined()
})

test("does not dispatch roles from command payloads or after the delimiter", () => {
  for (const role of Object.values(EXECUTABLE_ROLES)) {
    expect(internalExecutableRole(["flywheel", "serve", role])).toBeUndefined()
    expect(internalExecutableRole(["flywheel", "--", role])).toBeUndefined()
    expect(internalExecutableRole(["bun", "/checkout/src/cli/index.ts", "run", role])).toBeUndefined()
    expect(internalExecutableRole(["bun", "/checkout/src/cli/index.ts", role, "--", EXECUTABLE_ROLES.guardian])).toBe(role)
  }
})
