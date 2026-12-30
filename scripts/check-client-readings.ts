import * as fs from "node:fs"
import * as path from "node:path"
import type { Node } from "web-tree-sitter"
import { loadTreeSitterParser } from "../src/infra/parsing/tree-sitter-parser.js"

// A surface keeps its content in place while a newer one is read (PI-INTERACTION-298, ARCH-PROTOCOL-086). One rule in
// src/protocol/runtime/reading.ts decides that, `createReading` of each client applies it, and `ReadingView` of each
// client draws it. This check refuses the three ways around them that syntax can show, in both clients and in the
// protocol code that they share.
//
// What the check sees:
// - `resource`: `createResource` of solid-js outside the two `createReading` files. It gives undefined for a value that
//   is not read, and it drops the old value when its source changes.
// - `words`: text that says that a read runs, such as "Loading…" or "Reading the plan...", outside the reading owner.
//   The words end in an ellipsis, or they are the whole text of an element. Take them from `ReadingView`,
//   `readingWords`, `newerWords` or `firstReadWords`. Text of a button says that its action runs, and so does
//   "Updating" with an object, as in "Updating Flywheel…". Neither is refused.
// - `cleared`: a function that empties a signal, then calls `query`, then fills the same signal, also when the query is
//   an argument of the setter or the setter is the callback of `then`. The surface is blank between the two. A signal that only a `catch` fills holds the reason for a failure, and it may be
//   emptied first.
//
// What it cannot see:
// - A clear and a query in different functions, such as an effect that empties a signal and a helper that reads. It also
//   does not see a query behind a helper with another name, or a store field that is emptied.
// - A signal that is set to a state without the value, such as `setView({ status: "loading" })`.
// - Words without an ellipsis inside an attribute or a sentence, words that are built from parts, and other verbs.
// - A value of another scope that a surface keeps without saying so, or that an action uses. The types of `Held` and
//   `Current` and the shared behaviour test of each client cover that.

interface ClientReadingViolation {
  readonly file: string
  readonly line: number
  readonly rule: Rule
  readonly snippet: string
}

const ROOTS = ["src/tui", "src/protocol", "webview/src", "webview/local", "webview/editor", "webview/phone"]
const ADAPTERS = new Set(["src/tui/hooks/state/domains/create-reading.ts", "webview/src/client/reading/create-reading.ts"])
const NOT_PRODUCT = /\.test\.tsx?$|\.d\.ts$|fixture|\/test-support\//

const ADVICE = {
  resource: "read through createReading, which keeps the last value in place",
  words: "take the words of a running read from ReadingView, readingWords, newerWords or firstReadWords",
  cleared: "keep the value until the answer replaces it: read through createReading, or apply hold",
}

type Rule = keyof typeof ADVICE

const RUNNING_READ = /\b(?:(?:loading|reading|fetching|finding|searching|looking for)\b[^.…]*|updating|refreshing)(?:…|\.{3})/i
const WHOLE_TEXT = /^\s*(?:loading|reading|fetching|updating|refreshing)\s*$/i
const FUNCTIONS = new Set(["arrow_function", "function_declaration", "function_expression", "method_definition", "generator_function", "generator_function_declaration"])

export async function findClientReadingViolations(repoRoot: string): Promise<ClientReadingViolation[]> {
  const violations: ClientReadingViolation[] = []
  for (const file of ROOTS.flatMap((root) => sourceFiles(repoRoot, root)).sort()) {
    const parser = await loadTreeSitterParser(file.endsWith(".tsx") ? "tsx" : "typescript")
    const tree = parser.parse(fs.readFileSync(path.join(repoRoot, file), "utf8"))
    if (!tree) throw new Error(`client-readings: failed to parse ${file}`)
    const refuse = (rule: Rule, node: Node) => {
      violations.push({ file, line: node.startPosition.row + 1, rule, snippet: node.text.split("\n", 1)[0]!.trim().slice(0, 100) })
    }
    try {
      visit(tree.rootNode, (node) => {
        if (!ADAPTERS.has(file) && namesResource(node)) refuse("resource", node)
        if (saysReading(node) && !isInButton(node)) refuse("words", node)
        if (FUNCTIONS.has(node.type)) for (const clear of clearedReads(node)) refuse("cleared", clear)
      })
    } finally {
      tree.delete()
    }
  }
  return violations
}

function sourceFiles(repoRoot: string, root: string): string[] {
  if (!fs.existsSync(path.join(repoRoot, root))) return []
  return fs.readdirSync(path.join(repoRoot, root), { recursive: true, encoding: "utf8" })
    .map((name) => `${root}/${name.replaceAll(path.sep, "/")}`)
    .filter((file) => /\.tsx?$/.test(file) && !NOT_PRODUCT.test(file))
}

/** An import of `createResource` from solid-js under any local name, or its use through a namespace. */
function namesResource(node: Node): boolean {
  if (node.type === "member_expression") return node.childForFieldName("property")?.text === "createResource"
  if (node.type !== "import_specifier" || node.childForFieldName("name")?.text !== "createResource") return false
  return ancestor(node, ({ type }) => type === "import_statement")?.childForFieldName("source")?.text.slice(1, -1) === "solid-js"
}

function saysReading(node: Node): boolean {
  if (node.type === "jsx_text") return RUNNING_READ.test(node.text) || WHOLE_TEXT.test(node.text)
  if (node.type !== "string" && node.type !== "template_string") return false
  // A part that is computed counts as one word here. Its own text is visited by itself.
  return RUNNING_READ.test(node.namedChildren.map((part) => part?.type === "template_substitution" ? "x" : part?.text).join(""))
}

function isInButton(node: Node): boolean {
  return ancestor(node, (parent) => {
    const tag = parent.type === "jsx_element" ? parent.childForFieldName("open_tag") : parent.type === "jsx_self_closing_element" ? parent : null
    return tag?.childForFieldName("name")?.text.toLowerCase() === "button"
  }) !== undefined
}

/** The calls directly in `scope` that empty a signal which is filled again after a later query in `scope`. */
function clearedReads(scope: Node): readonly Node[] {
  const clears: { readonly setter: string; readonly node: Node }[] = []
  const refused = new Set<Node>()
  let queried: typeof clears = []
  const fill = (setter: string) => {
    const clear = queried.findLast((entry) => entry.setter === setter)
    if (clear) refused.add(clear.node)
  }
  visitEvaluated(scope, (node) => {
    if (node.type !== "call_expression") return
    const callee = node.childForFieldName("function")
    const own = ancestor(node, ({ type }) => FUNCTIONS.has(type))?.id === scope.id
    const argument = node.childForFieldName("arguments")?.namedChildren[0]
    const method = callee?.type === "member_expression" ? callee.childForFieldName("property")?.text : undefined
    if (own && method === "query") queried = [...clears]
    if (method === "then" && argument?.type === "identifier") fill(argument.text)
    if (callee?.type !== "identifier" || !/^set[A-Z]/.test(callee.text)) return
    if (!isEmpty(argument)) {
      if (!isInFailure(node, scope)) fill(callee.text)
    } else if (own) clears.push({ setter: callee.text, node })
  })
  return [...refused]
}

/** Whether a setter that takes `value` leaves its signal without content. An empty string does not count, because it is
 *  the start of a text field and not a value that left. */
function isEmpty(value: Node | null | undefined): boolean {
  switch (value?.type) {
    case undefined: case "undefined": case "null": return true
    case "array": case "object": return value.namedChildCount === 0
    case "as_expression": return isEmpty(value.namedChildren[0])
    case "new_expression": return /^(?:Map|Set)$/.test(value.childForFieldName("constructor")?.text ?? "") && !value.childForFieldName("arguments")?.namedChildCount
    default: return false
  }
}

/** Whether `node` runs only after a rejection: in a `catch` clause, or in the callback of a `.catch` call. */
function isInFailure(node: Node, scope: Node): boolean {
  for (let current = node.parent; current && current.id !== scope.id; current = current.parent) {
    if (current.type === "catch_clause") return true
    if (current.type !== "arguments") continue
    const callee = current.parent?.childForFieldName("function")
    if (callee?.type === "member_expression" && callee.childForFieldName("property")?.text === "catch") return true
  }
  return false
}

function ancestor(node: Node, matches: (parent: Node) => boolean): Node | undefined {
  for (let current = node.parent; current; current = current.parent) if (matches(current)) return current
  return undefined
}

function visit(node: Node, inspect: (node: Node) => void): void {
  inspect(node)
  for (const child of node.namedChildren) if (child) visit(child, inspect)
}

/** Visits a call after its callee and its arguments, as it runs. */
function visitEvaluated(node: Node, inspect: (node: Node) => void): void {
  for (const child of node.namedChildren) if (child) visitEvaluated(child, inspect)
  inspect(node)
}

if (import.meta.main) {
  const violations = await findClientReadingViolations(path.resolve(import.meta.dir, ".."))
  for (const { file, line, rule, snippet } of violations) console.error(`${file}:${line} ${rule}: ${snippet}\n  ${ADVICE[rule]}`)
  if (violations.length > 0) process.exit(1)
  console.log("Client readings check passed")
}
