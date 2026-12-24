import { Schema } from "effect"
import { Host } from "psychoscript/effect"
import type { Json } from "psychoscript/effect"
import { SearchInput } from "../tool-catalog.js"
import { callArgument, type RunContext } from "./run-context.js"

const decodeSearch = Schema.decodeUnknownSync(SearchInput)

function searchRequest(data: Json): typeof SearchInput.Type {
  try {
    return decodeSearch(typeof data === "string" ? { query: data, includeNative: true } : data)
  } catch (cause) {
    throw Host.fail("InvalidToolInput", `Invalid input for tool 'searchCatalog': ${String(cause)}`)
  }
}

/** `searchCatalog(request)`: finds the tools that this script can call. A string searches all of them, native tools
 *  included, because an empty answer would tell the agent that a tool it can call does not exist.
 *  Synchronous, as the catalog prompt's signature states, and also awaitable, because each other call is awaited. */
export const searchCatalog = (run: RunContext) =>
  Host.fn((args) => run.catalog().search(callArgument("searchCatalog", args, searchRequest)), { type: "sync-thenable" })
