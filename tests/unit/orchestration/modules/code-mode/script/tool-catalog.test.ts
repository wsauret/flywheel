import { describe, expect, test } from "bun:test"
import type { CodeNamespace } from "../../../../../../src/orchestration/module-contract/module-seams.js"
import type { CodeModeToolDescriptor } from "../../../../../../src/orchestration/modules/code-mode/descriptors.js"
import { prepareToolCatalog } from "../../../../../../src/orchestration/modules/code-mode/script/tool-catalog.js"
import type { JsonSchema } from "../../../../../../src/orchestration/modules/code-mode/script/tool-schema.js"

const IDENTIFIER: JsonSchema = { type: "object", properties: { id: { type: "string" } }, required: ["id"] }

const tool = (name: string, description: string, inputSchema: JsonSchema = IDENTIFIER): CodeModeToolDescriptor => ({
  name,
  path: name.split("."),
  description,
  inputSchema,
})

/** A tool of one external server, as the MCP module names it. */
const served = (namespace: string, name: string, description: string): CodeModeToolDescriptor => ({ ...tool(`${namespace}.${name}`, description), namespace })

const paths = (catalog: ReturnType<typeof prepareToolCatalog>, request: Parameters<ReturnType<typeof prepareToolCatalog>["search"]>[0]) =>
  catalog.search(request).items.map((item) => item.path)

describe("Code Mode catalog", () => {
  test("renders field JSDoc, bracket notation, and the bridged result type in each signature", () => {
    const listIssues = tool("github.list_issues", "List issues in a repository", {
      type: "object",
      properties: {
        owner: { type: "string", description: "Repository owner" },
        perPage: { type: "number", description: "Results per page", default: 30 },
      },
      required: ["owner"],
    })
    const resolve = tool("context7.resolve-library-id", "Resolve a Context7 library ID", {
      type: "object",
      properties: { libraryName: { type: "string" } },
      required: ["libraryName"],
    })
    const catalog = prepareToolCatalog([listIssues, resolve])
    const [context7, github] = catalog.search({}).items
    expect(github?.signature).toStartWith([
      "tools.github.list_issues(input: {",
      "  /** Repository owner */",
      "  owner: string,",
      "  /**",
      "   * Results per page",
      "   * @default 30",
      "   */",
      "  perPage?: number,",
      "}): Promise<{",
    ].join("\n"))
    expect(github?.signature).toContain("content: unknown,")
    expect(context7?.signature).toStartWith('tools.context7["resolve-library-id"](input: {\n  libraryName: string,\n}): Promise<{')
    expect(paths(catalog, { query: 'tools.context7["resolve-library-id"]' })).toEqual(['tools.context7["resolve-library-id"]'])
  })
})

describe("searchCatalog ranking", () => {
  test("ranks complete tools for a long query and returns callable paths", () => {
    const catalog = prepareToolCatalog([
      tool("thread.uploadFile", "Upload one readable local file to the current Discord thread"),
      tool("thread.generateImage", "Generate an image and upload it to the current Discord thread"),
      tool("orders.lookup", "Look up an order by ID"),
    ])
    const result = catalog.search({ query: "send message attachment upload file to current Discord thread", limit: 2 })
    expect(result.items.map((item) => item.path)).toEqual(["tools.thread.uploadFile", "tools.thread.generateImage"])
    expect(result.items[0]?.signature).toStartWith("tools.thread.uploadFile(input: ")
    expect(result).toMatchObject({ remaining: 0, next: null })
  })

  test("defaults to 10 results with a next offset and resolves exact tool paths", () => {
    const catalog = prepareToolCatalog(Array.from({ length: 14 }, (_, index) => tool(`many.tool${index}`, `Numbered tool ${index}`)))
    const page = catalog.search({})
    expect(page).toMatchObject({ remaining: 4, next: { offset: 10 } })
    expect(page.items).toHaveLength(10)
    for (const query of ["many.tool13", "tools.many.tool13"]) {
      expect(catalog.search({ query })).toMatchObject({ items: [{ path: "tools.many.tool13", description: "Numbered tool 13" }], remaining: 0, next: null })
    }
  })

  test("pages alphabetically across the catalog and scopes searches to a namespace subtree", () => {
    const catalog = prepareToolCatalog([
      tool("slack.administrator.list", "List administrators"),
      tool("github.list_issues", "List issues"),
      tool("github.create_issue", "Create an issue"),
      tool("linear.list_issues", "List Linear issues"),
      tool("slack.admin.invite", "Invite"),
      tool("slack.admin.users.list", "List users"),
    ])
    const ordered = ["github.create_issue", "github.list_issues", "linear.list_issues", "slack.admin.invite", "slack.admin.users.list", "slack.administrator.list"]
    const page = catalog.search({})
    expect(page).toMatchObject({ remaining: 0, next: null })
    expect(page.items.map((item) => item.path)).toEqual(ordered.map((name) => `tools.${name}`))
    expect(catalog.search({ limit: 1, offset: 1 })).toMatchObject({ items: [{ path: "tools.github.list_issues" }], remaining: 4, next: { offset: 2 } })
    expect(catalog.search({ limit: 1, offset: 6 })).toStrictEqual({ items: [], remaining: 0, next: null })
    expect(paths(catalog, { query: "", namespace: "github" })).toEqual(["tools.github.create_issue", "tools.github.list_issues"])
    expect(paths(catalog, { query: "issues", namespace: "linear" })).toEqual(["tools.linear.list_issues"])
    expect(paths(catalog, { namespace: "slack.admin" })).toEqual(["tools.slack.admin.invite", "tools.slack.admin.users.list"])
    // A query without words browses.
    expect(paths(catalog, { query: "*", namespace: "slack.admin" })).toEqual(["tools.slack.admin.invite", "tools.slack.admin.users.list"])
  })

  test("matches input parameter names and partial words", () => {
    const catalog = prepareToolCatalog([
      tool("files.upload", "Send a document to the workspace", {
        type: "object",
        properties: { attachment: { type: "string", description: "Local path of the payload to send" } },
        required: ["attachment"],
      }),
      tool("files.other", "Rename the workspace"),
    ])
    expect(paths(catalog, { query: "attachment" })).toEqual(["tools.files.upload"])
    expect(paths(catalog, { query: "docum" })).toEqual(["tools.files.upload"])
  })

  test("a plural term matches singular-only text, and a name match outranks it", () => {
    const catalog = prepareToolCatalog([
      tool("tracker.fetch_all", "Fetch every open issue in the project"),
      tool("github.list_issues", "List issues"),
      tool("misc.rename", "Rename the workspace"),
    ])
    expect(paths(catalog, { query: "issues", namespace: "tracker" })).toEqual(["tools.tracker.fetch_all"])
    expect(paths(catalog, { query: "issues" })).toEqual(["tools.github.list_issues", "tools.tracker.fetch_all"])
  })

  // The next four cases are ported from opencode packages/codemode/test/codemode.test.ts at the commit that the ranker
  // names (MIT, THIRD-PARTY-NOTICES.md).
  test("ranks by rare words, prefers short names and matches partial words", () => {
    const catalog = prepareToolCatalog([
      tool("gmail.list_labels", "List the labels in the mailbox"),
      tool("gmail.list_messages", "List messages"),
      tool("slack.list_channels", "List channels"),
      tool("slack.list_users", "List users"),
      tool("slack.list_user_groups", "List user groups"),
      tool("slack.get_schedules", "Get scheduled messages"),
    ])
    expect(paths(catalog, { query: "list gmail labels" })[0]).toBe("tools.gmail.list_labels")
    expect(paths(catalog, { query: "users", namespace: "slack" })[0]).toBe("tools.slack.list_users")
    expect(paths(catalog, { query: "schedu" })).toEqual(["tools.slack.get_schedules"])
    expect(paths(catalog, { query: "labels", namespace: "slack" })).toEqual([])
  })

  test("matches short plurals and a query of one common word", () => {
    const catalog = prepareToolCatalog([tool("cloud.describe_vm", "Describe a virtual machine"), tool("cloud.list_all_issues", "List issues")])
    expect(paths(catalog, { query: "vms" })[0]).toBe("tools.cloud.describe_vm")
    expect(paths(catalog, { query: "all" })).toEqual(["tools.cloud.list_all_issues"])
  })

  test("matches whole words, not the inside of a word", () => {
    const catalog = prepareToolCatalog([tool("cloudflare.get_timezones", "List timezones"), tool("cloudflare.get_zones", "List zones")])
    expect(paths(catalog, { query: "zones" })).toEqual(["tools.cloudflare.get_zones"])
  })

  test("matches words outside ASCII", () => {
    const catalog = prepareToolCatalog([tool("notes.find", "搜索记录"), tool("notes.menu", "Lister le menu du café"), tool("notes.archive", "Archive notes")])
    expect(paths(catalog, { query: "记录" })).toEqual(["tools.notes.find"])
    // A decomposed accent matches the composed form.
    expect(paths(catalog, { query: "cafe\u0301" })).toEqual(["tools.notes.menu"])
  })

  test("a native tool that the query names comes before external tools that match better", () => {
    const native = (name: string, description: string): CodeModeToolDescriptor => ({ ...tool(name, description), direct: true })
    const catalog = prepareToolCatalog([
      native("read", "Return the contents of a file from disk"),
      native("web_fetch", "Open a page"),
      tool("mail.read", "Read"),
      tool("drive.read_file", "Read read read"),
    ])
    const all = (query: string) => paths(catalog, { query, includeNative: true })
    expect(all("Read, please")[0]).toBe("tools.read")
    expect(all("web_fetch read").slice(0, 2).toSorted()).toEqual(["tools.read", "tools.web_fetch"])
    // A word of the name is not the name.
    expect(all("fetch the read receipts")[0]).toBe("tools.read")
    expect(all("reading")).not.toContain("tools.read")
    expect(paths(catalog, { query: "read" })).toEqual(["tools.mail.read", "tools.drive.read_file"])
  })

  test("a namespace's description helps to find its tools", () => {
    const catalog = prepareToolCatalog([served("acme", "lookup", "Look up"), served("other", "lookup", "Look up")], [{ name: "acme", description: "Invoices and payments" }])
    expect(paths(catalog, { query: "invoices" })).toEqual(["tools.acme.lookup"])
  })

  test("a server whose name starts with another server's name is searched and described as itself", () => {
    const namespaces: CodeNamespace[] = [{ name: "work", description: "Invoices", instructions: "Ask work first." }, { name: "work.docs", description: "Manuals", instructions: "Ask docs first." }]
    const docs = served("work.docs", "lookup", "Look up")
    const both = prepareToolCatalog([served("work", "list", "List"), docs], namespaces)
    expect(paths(both, { query: "invoices" })).toEqual(["tools.work.list"])
    expect(paths(both, { namespace: "work" })).toEqual(["tools.work.list"])
    expect(both.search({ namespace: "work.docs" })).toMatchObject({ items: [{ path: "tools.work.docs.lookup" }], instructions: "Ask docs first." })
    // The agent can call no tool of `work`, so that server says nothing to it.
    for (const tools of [[docs], [{ ...served("work", "list", "List"), refused: true as const }, docs]]) {
      expect(prepareToolCatalog(tools, namespaces).search({ namespace: "work" })).toEqual({ items: [], remaining: 0, next: null })
    }
  })
})

describe("searchCatalog instructions", () => {
  const WORK: CodeNamespace = { name: "work", description: "Tickets", instructions: "Call list first." }
  const tools = Array.from({ length: 12 }, (_, index) => served("work", `tool${index}`, "Work tool"))

  test("returns a server's instructions on the first page of a search of that whole server, and on no other search", () => {
    const { search } = prepareToolCatalog([...tools, served("work", "admin.invite", "Invite"), served("other", "lookup", "Look up")], [WORK, { name: "other", description: "Other" }])
    expect(search({ namespace: "work" })).toMatchObject({ remaining: 3, instructions: "Call list first." })
    expect(search({ namespace: "work", query: "invite" }).instructions).toBe("Call list first.")
    for (const request of [{}, { query: "work" }, { query: "work.tool1" }, { namespace: "work", offset: 10 }, { namespace: "work.admin" }, { namespace: "other" }, { namespace: "missing" }]) {
      expect(search(request), JSON.stringify(request)).not.toHaveProperty("instructions")
    }
  })

  test("a server whose tools the agent cannot call gives no instructions", () => {
    const { search } = prepareToolCatalog(tools.map((entry) => ({ ...entry, refused: true as const })), [WORK])
    expect(search({ namespace: "work" })).toEqual({ items: [], remaining: 0, next: null })
  })
})

test("the copied ranker is the pinned upstream slice with only its listed edits", async () => {
  const upstream = await Bun.file(new URL("upstream-tool-ranking.txt", import.meta.url)).text()
  expect(new Bun.CryptoHasher("sha256").update(upstream).digest("hex")).toBe("af5bf2d2dc68779724ead44ac68bb0229bd198468aed9729d1dc95ae08a44169")
  const [before, after] = [upstream.indexOf("// Built once per search index on the first query."), upstream.indexOf("const buildWordIndex")]
  const edits = [
    ["  readonly description: ToolDescription\n", "  readonly description: { readonly path: string }\n"],
    ["type SearchEntry =", "export type SearchEntry ="],
    ["readonly text: () => Readonly<Record<SearchField, ReadonlyArray<string>>>", "readonly text: () => SearchText"],
    ["const fieldWeights: Record<SearchField, number> =", "const fieldWeights ="],
    ["Object.keys(fieldWeights) as ReadonlyArray<SearchField>", '["name", "namespace", "description", "namespaceDescription", "parameters"] as const'],
    ["const splitWords", "export const splitWords"],
    ["  if (/^[\\x00-", "  // oxlint-disable-next-line no-control-regex -- the range is all of ASCII\n  if (/^[\\x00-"],
    ["type WordIndex =", "export type WordIndex ="],
    ["const buildWordIndex = (texts: ReadonlyArray<Readonly<Record<SearchField, ReadonlyArray<string>>>>)", "export const buildWordIndex = (texts: ReadonlyArray<SearchText>)"],
    ["(texts: ReadonlyArray<string>) => texts.flatMap(", "(parts: ReadonlyArray<string>) => parts.flatMap("],
    [`  const averageLength = Object.fromEntries(
    searchFields.map((field) => [
      field,
      fields.reduce((sum, entry) => sum + entry[field].length, 0) / texts.length || 1,
    ]),
  ) as Record<SearchField, number>
`, `  const average = (field: SearchField) => fields.reduce((sum, entry) => sum + entry[field].length, 0) / texts.length || 1
  const averageLength = {
    name: average("name"),
    namespace: average("namespace"),
    description: average("description"),
    namespaceDescription: average("namespaceDescription"),
    parameters: average("parameters"),
  }
`],
    ["  fields.forEach((entry, position) => {", "  for (const [position, entry] of fields.entries()) {"],
    ["      posting.weights.push(weight)\n    }\n  })\n", "      posting.weights.push(weight)\n    }\n  }\n"],
    [`const rank = (
  entries: ReadonlyArray<SearchEntry>,
  query: string,
  index: ReadonlyArray<SearchEntry>,
): Array<SearchEntry> => {`, `export const rank = <Entry extends SearchEntry>(
  entries: ReadonlyArray<Entry>,
  query: string,
  index: ReadonlyArray<Entry>,
  wordIndex: () => WordIndex,
): Array<Entry> => {`],
    ["const words = wordIndexFor(index)", "const words = wordIndex()"],
    [`  if (terms.length === 0)
    return [...entries].sort((left, right) => compareText(left.description.path, right.description.path))
`, ""],
    ["const allowed = entries === index ? undefined : new Set(", "const allowed = new Set("],
    ["if (allowed && !allowed.has(position))", "if (!allowed.has(position))"],
  ] as const
  const expected = edits.reduce((text, [original, edited]) => {
    expect(text.split(original), original).toHaveLength(2)
    return text.replace(original, () => edited)
  }, upstream.slice(0, before) + upstream.slice(after))
  const copy = await Bun.file(new URL("../../../../../../src/orchestration/modules/code-mode/script/tool-ranking.ts", import.meta.url)).text()
  const declared = `export const compareText = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0)

type SearchText = { readonly [Field in SearchField]: ReadonlyArray<string> }

`
  // The header comment ends at the first line of code; from there the file is the declarations and the edited slice.
  expect(copy.replace(/^(?:\/\/.*\n)+/, "").replace(/^ *\/\/ SAFETY: .*\n/gm, "")).toBe(declared + expected)
})
