import { expect, test } from "bun:test"
import { mkdirSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { findClientReadingViolations } from "../../../scripts/check-client-readings.js"
import { temporaryDirectories } from "../../helpers/directories.js"

const temporaryDirectory = temporaryDirectories()

async function rulesOf(file: string, source: string): Promise<readonly string[]> {
  const root = temporaryDirectory("flywheel-client-readings-")
  mkdirSync(dirname(join(root, file)), { recursive: true })
  writeFileSync(join(root, file), source)
  return (await findClientReadingViolations(root)).map(({ line, rule }) => `${line} ${rule}`)
}

const RESOURCE = 'import { createResource as read } from "solid-js"'
const clearing = (body: string) => `async function open(id) {\n${body}\n}`

test.each<[name: string, source: string, refused: readonly string[]]>([
  ["a resource of its own", RESOURCE, ["1 resource"]],
  ["a resource through a namespace", 'import * as solid from "solid-js"\nsolid.createResource(read)', ["2 resource"]],
  ["another function with that name", 'import { createResource } from "./mcp.js"\ncreateResource()', []],

  ["the words of a first read", "const view = <p>Loading…</p>", ["1 words"]],
  ["words without an ellipsis as the whole text", "const view = <p>\n  Loading\n</p>", ["1 words"]],
  ["words that name what is read", 'const text = "Reading the plan..."', ["1 words"]],
  ["words around a value", `const text = \`Fetching \${name}…\``, ["1 words"]],
  ["the mark of a newer read", 'const mark = held.newer ? "Updating…" : ""', ["1 words"]],
  ["another verb for the mark of a newer read", 'const mark = held.newer ? "Refreshing..." : ""', ["1 words"]],
  ["words from the owner", `const text = \`  \${firstReadWords("Loading", "...")}\``, []],
  ["a button that says that its action runs", 'const view = <button>{busy() ? "Updating…" : "Update"}</button>', []],
  ["the label of a terminal button", 'const view = <Button label={busy() ? "Loading..." : "Load"} />', []],
  ["an action that names its object", 'const text = "Updating Flywheel…"', []],
  ["an action", 'const text = "Saving…"', []],
  ["a state that is no text", 'const state = "loading"', []],

  ["a value that is cleared before its query", clearing("setRows(undefined)\nconst answer = await client.query({ id })\nsetRows(answer.rows)"), ["2 cleared"]],
  ["a list that is cleared before its query's callback", clearing("setRows([])\nvoid client.query({ id }).then((answer) => setRows(answer.rows))"), ["2 cleared"]],
  ["a value whose query is an argument of its setter", clearing("setRows(undefined)\nsetRows((await client.query({ id })).rows)"), ["2 cleared"]],
  ["a value whose setter is the callback of its query", clearing("setRows(undefined)\nvoid client.query({ id }).then(setRows)"), ["2 cleared"]],
  ["a typed map that is cleared before its query", clearing("setRows(new Map<string, Row>())\nconst answer = await client.query({ id })\nsetRows(answer.rows)"), ["2 cleared"]],
  ["a typed list that is cleared before its query", clearing("setRows([] as Row[])\nconst answer = await client.query({ id })\nsetRows(answer.rows)"), ["2 cleared"]],
  ["a first value that is no empty one", clearing("setRows(new Map(known))\nconst answer = await client.query({ id })\nsetRows(answer.rows)"), []],
  ["a value that stays until its answer", clearing("const answer = await client.query({ id })\nsetRows(answer.rows)"), []],
  ["a failure that a new try clears", clearing("setProblem(undefined)\ntry { setRows((await client.query({ id })).rows) } catch (cause) { setProblem(cause) }"), []],
  ["a clear in another handler", clearing("const close = () => setRows(undefined)\nsetRows((await client.query({ id })).rows)"), []],
])("%s", async (_name, source, refused) => {
  expect(await rulesOf("webview/src/app/view.tsx", source)).toEqual(refused)
  expect(await rulesOf("src/tui/modals/view.tsx", source)).toEqual(refused)
})

test("only the adapters of the two clients read through a resource", async () => {
  expect(await rulesOf("webview/src/client/reading/create-reading.ts", RESOURCE)).toEqual([])
  expect(await rulesOf("src/tui/hooks/state/domains/create-reading.ts", RESOURCE)).toEqual([])
})
