import { expect, test } from "bun:test"
import { personShellProblem } from "../../../../src/protocol/session/person-shell-command.js"

test("a blank, multiline or NUL command stays in the prompt with a reason", () => {
  for (const command of ["", " \t", "pwd\n", "a\rb", "a\r\nb", "a\0b"]) {
    expect(personShellProblem(command)).toBeTruthy()
  }
  expect(personShellProblem("printf '%s\\n' hi && pwd")).toBeUndefined()
})
