import { expect, test } from "bun:test"
import { personShellCommand, personShellStatus } from "../../../../../src/protocol/client/chat/person-shell.js"
import type { FrontendToolEntry } from "../../../../../src/protocol/runtime/app-service-types.js"

test("only an initial bang and space enter shell mode, preserving untrimmed input", () => {
  for (const message of ["hello", "!", "!word", "!!", "![image](file)", "!\tpwd", " ! pwd", "/help"]) {
    expect(personShellCommand(message)).toBeUndefined()
  }
  expect(personShellCommand("! ")).toBe("")
  expect(personShellCommand("!   printf 'a  b'  ")).toBe("  printf 'a  b'  ")
})

test("a completed launch shows live activity, the exit code or a stop instead of the termination code", () => {
  const row = {
    kind: "tool", id: "person-shell:1", status: "completed", name: "bash", action: "shell_exec",
    presentation: { name: "You · Bash", detail: "pwd" }, timestamp: 1, background: true, personShell: { shell: "Bash" },
  } as const satisfies FrontendToolEntry
  expect(personShellStatus(row, true)).toBe("Running")
  expect(personShellStatus(row, false)).toBe("Status unknown")
  expect(personShellStatus({ ...row, personShell: { shell: "Bash", outcome: "completed" } }, false)).toBe("Ended")
  expect(personShellStatus({ ...row, exitCode: 0 }, true)).toBe("Exit 0")
  expect(personShellStatus({ ...row, exitCode: 0 }, false)).toBe("Exit 0")
  const failed = { ...row, personShell: { shell: "Bash", outcome: "failed" } } as const
  expect(personShellStatus(failed, false)).toBe("Failed")
  expect(personShellStatus({ ...failed, exitCode: 2 }, false)).toBe("Exit 2")
  for (const outcome of ["stopped", "cancelled"] as const) {
    expect(personShellStatus({ ...row, exitCode: 143, personShell: { shell: "Bash", outcome } }, false)).toBe("Stopped")
  }
})
