import { Schema } from "effect"
import type { CodeNamespace } from "../../../module-contract/module-seams.js"
import { toolExpression } from "../../../agent-runtime/tools/dispatch/tool-expression.js"
import { CodeToolResultSchema, type CodeModeToolDescriptor } from "../descriptors.js"
import { buildWordIndex, compareText, rank, splitWords, type SearchEntry, type WordIndex } from "./tool-ranking.js"
import { inputPropertyNames, inputTypeScript, jsonSchemaToTypeScript, outputTypeScript } from "./tool-schema.js"

const PositiveInt = Schema.Int.check(Schema.isGreaterThan(0))
const NonNegativeInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

/** The input of the `searchCatalog` global. A namespace scopes the search to external tools. */
export const SearchInput = Schema.Struct({
  query: Schema.optionalKey(Schema.String),
  namespace: Schema.optionalKey(Schema.String),
  limit: Schema.optionalKey(PositiveInt),
  offset: Schema.optionalKey(NonNegativeInt),
  includeNative: Schema.optionalKey(Schema.Boolean.annotate({ description: "Also search the tools outside namespaces" })),
})
type SearchRequest = typeof SearchInput.Type

const SearchItem = Schema.Struct({ path: Schema.String, description: Schema.String, signature: Schema.String })
const SearchResultSchema = Schema.Struct({
  items: Schema.Array(SearchItem),
  remaining: NonNegativeInt,
  next: Schema.NullOr(Schema.Struct({ offset: NonNegativeInt })),
  instructions: Schema.optionalKey(Schema.String.annotate({ description: "How the server says to use its tools, on the first page of its namespace" })),
})
type SearchResult = typeof SearchResultSchema.Type

/** The signature of `searchCatalog` for the tool description. A string is a `query` over every tool the script can call. */
export const searchSignature = `searchCatalog(input: string | ${inputTypeScript({ input: SearchInput }, true)}): ${outputTypeScript({ input: SearchInput, output: SearchResultSchema }, true)}`

const DEFAULT_SEARCH_LIMIT = 10

// Only encoders that replace the default envelope supply their own return type.
const RESULT_TYPE = outputTypeScript({ input: {}, output: CodeToolResultSchema }, true)

interface CatalogEntry extends SearchEntry {
  readonly descriptor: CodeModeToolDescriptor
  /** The tool as a result page shows it, whose `path` is the dotted tool name until then. */
  readonly description: typeof SearchItem.Type
}

/** The search over the tools of one agent. */
export interface ToolCatalog {
  readonly search: (request: SearchRequest) => SearchResult
}

// Browse and exact lookups need no word index, and only the result page needs signatures, so both are made on demand
// and kept with this revision.
function catalogEntry(descriptor: CodeModeToolDescriptor, position: number, namespaces: readonly CodeNamespace[]): CatalogEntry {
  const name = descriptor.path.at(-1) ?? ""
  let signature: string | undefined
  return {
    descriptor,
    description: {
      path: descriptor.name,
      description: descriptor.description,
      get signature() {
        signature ??= `${toolExpression(descriptor.name)}(input: ${jsonSchemaToTypeScript(descriptor.inputSchema, !descriptor.compact)}): Promise<${descriptor.returns ?? RESULT_TYPE}>`
        return signature
      },
    },
    position,
    text: () => ({
      namespace: descriptor.path.slice(0, -1),
      name: [name],
      description: [descriptor.description],
      parameters: inputPropertyNames({ input: descriptor.inputSchema }),
      namespaceDescription: namespaces.flatMap(({ name: namespace, description }) => descriptor.namespace === namespace ? [description] : []),
    }),
    nameLength: splitWords(name).length,
  }
}

/** The tools of one revision, ready to search, with what each external namespace says of itself. */
export function prepareToolCatalog(descriptors: readonly CodeModeToolDescriptor[], namespaces: readonly CodeNamespace[] = []): ToolCatalog {
  const entries = descriptors
    .toSorted((left, right) => compareText(left.name, right.name))
    .map((descriptor, position) => catalogEntry(descriptor, position, namespaces))
  let index: WordIndex | undefined
  const wordIndex = (): WordIndex => {
    index ??= buildWordIndex(entries.map((entry) => entry.text()))
    return index
  }

  /** The matches of a query, best first. A native tool that the query names comes first: an agent that names a tool
   *  wants that tool, and external tools that repeat the word would otherwise outrank it. */
  const matches = (scoped: readonly CatalogEntry[], query: string): readonly CatalogEntry[] => {
    const words = new Set(query.toLowerCase().split(/[^a-z0-9_-]+/))
    const named = Map.groupBy(rank(scoped, query, entries, wordIndex), ({ descriptor }) => descriptor.direct === true && words.has(descriptor.name.toLowerCase()))
    return [...named.get(true) ?? [], ...named.get(false) ?? []]
  }

  const search = (request: SearchRequest): SearchResult => {
    const query = (request.query ?? "").trim()
    const offset = request.offset ?? 0
    const { namespace } = request
    const declared = namespaces.find(({ name }) => name === namespace)
    const scoped = entries.filter(({ descriptor }) => {
      if (descriptor.refused) return false
      if (descriptor.direct) return namespace === undefined && request.includeNative === true
      if (declared !== undefined) return descriptor.namespace === declared.name
      return namespace === undefined || descriptor.name === namespace || descriptor.name.startsWith(`${namespace}.`)
    })
    const pathQuery = query.startsWith("tools.") ? query.slice("tools.".length) : query
    const exact = pathQuery === ""
      ? undefined
      : scoped.find(({ description }) => description.path === pathQuery || toolExpression(description.path) === query)
    const ranked = exact !== undefined ? [exact] : splitWords(pathQuery).length === 0 ? scoped : matches(scoped, pathQuery)
    const items = ranked
      .slice(offset, offset + (request.limit ?? DEFAULT_SEARCH_LIMIT))
      .map(({ description }) => ({ ...description, path: toolExpression(description.path) }))
    const remaining = Math.max(0, ranked.length - offset - items.length)
    // A server whose tools this agent cannot call says nothing to it.
    const instructions = offset === 0 && scoped.length > 0 ? declared?.instructions : undefined
    return { items, remaining, next: remaining > 0 ? { offset: offset + items.length } : null, ...(instructions === undefined ? {} : { instructions }) }
  }

  return { search }
}
