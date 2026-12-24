import { Effect } from "effect"
import { Host } from "psychoscript/effect"
import type { Json } from "psychoscript/effect"
import { isRecord } from "../../../../../infra/guards/record.js"
import type { CodeModeToolDescriptor } from "../../descriptors.js"
import { SearchInput } from "../tool-catalog.js"
import { callArgument, type RunContext } from "./run-context.js"
import { searchCatalog } from "./search-catalog.js"

/** The callable tools by path segment. A node can be a tool, a namespace, or both. */
export interface ToolTree {
  readonly children: Map<string, ToolTree>
  tool?: CodeModeToolDescriptor
  visible: boolean
}

export function toolTree(descriptors: readonly CodeModeToolDescriptor[]): ToolTree {
  const root: ToolTree = { children: new Map(), visible: true }
  for (const descriptor of descriptors) {
    let node = root
    for (const segment of descriptor.path) {
      const child = node.children.get(segment) ?? { children: new Map(), visible: false }
      node.children.set(segment, child)
      // A refused tool can still be the namespace of a permitted one.
      if (!descriptor.refused) child.visible = true
      node = child
    }
    node.tool = descriptor
  }
  return root
}

// A bracket segment may hold dots: `tools["github.search"]` names the same tool as `tools.github.search`.
const canonical = (path: ReadonlyArray<string>): string[] => path.flatMap((segment) => segment.split("."))

const lookup = (root: ToolTree, segments: ReadonlyArray<string>): ToolTree | undefined =>
  segments.reduce<ToolTree | undefined>((node, segment) => node?.children.get(segment), root)

/** The input of the native file search. A catalog query lands here under the wrong name, and the tool's own refusal
 *  would only name the missing `pattern`. */
function fileSearchInput(data: Json): Json {
  if (isRecord(data) && !("pattern" in data) && Object.keys(SearchInput.fields).some((field) => field in data)) {
    throw Host.fail("InvalidToolInput", "tools.search searches file contents and needs `pattern`. To find tools, call searchCatalog({ query }).")
  }
  return data
}

/** The `tools` namespace: `await tools.<name>(input)`. */
export function tools(run: RunContext) {
  // The interpreter can suspend a script around a durable call, and starts one
  // when the program next stops, at most one slice after the program made it.
  // It resolves the path where the program makes the call, so the console line
  // is read here and the nested row lands between the lines before and after
  // the call. The nested tool dispatch decodes a tool's input.
  const call = (name: string, decode = (data: Json) => data) => {
    const line = run.loggedLines()
    return Host.durableFn({
      start: (args, { key }) => Effect.try({
        try: () => {
          run.calls.start({ key, name, input: callArgument(name, args, decode), line })
          return null
        },
        catch: (error) => error,
      }),
      wait: (_data, { key }) => run.calls.wait(key, name),
      // The host's nested batch owns the call and ends it with the script.
      cancel: () => Effect.void,
    })
  }
  // A rejected promise, not a thrown failure, so `.catch` on the call recovers.
  const notCallable = (name: string) => Host.fn(() => Promise.reject(Host.fail("UnknownTool", `Tool '${name}' is not callable.`)))
  return Host.namespace({
    keys: (path) => {
      const segments = canonical(path)
      const node = lookup(run.tools, segments)
      if (!node?.visible) throw Host.fail("UnknownTool", `Unknown tool namespace '${segments.join(".")}'.`)
      return [...node.children].filter(([, child]) => child.visible).map(([name]) => name)
    },
    // A name the catalog does not hold still goes to the host, which may
    // hold a tool that arrived after the catalog, and answers UnknownTool otherwise.
    resolve: (path) => {
      const segments = canonical(path)
      const name = segments.join(".")
      const node = lookup(run.tools, segments)
      if (node === undefined) return name === "searchCatalog" ? searchCatalog(run) : call(name)
      if (node.tool === undefined) return notCallable(name)
      return name === "search" && node.tool.direct ? call(name, fileSearchInput) : call(name)
    },
  })
}
