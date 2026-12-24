import { Effect, Schema } from "effect"
import { Host } from "psychoscript/effect"
import { readOptions } from "./bun-file.js"
import { ask, type RunContext } from "./run-context.js"

// `Bun.Glob` over the script form of the list tool. Its shape and its options are adapted from opencode
// `packages/core/src/codemode/bun.ts` at 29036a10c1ef18dee729fa3b8f4ff54dedc5908e (MIT, THIRD-PARTY-NOTICES.md).

const OPTIONS = { cwd: "string", dot: "boolean", absolute: "boolean", onlyFiles: "boolean" } as const
const Options = Schema.Struct({ cwd: Schema.optional(Schema.String), dot: Schema.optional(Schema.Boolean), absolute: Schema.optional(Schema.Boolean), onlyFiles: Schema.optional(Schema.Boolean) })
const decodeOptions = Schema.decodeUnknownSync(Options)
const decodeFound = Schema.decodeUnknownSync(Schema.Struct({ paths: Schema.Array(Schema.String), note: Schema.optionalKey(Schema.String) }))
const decodePattern = Schema.decodeUnknownSync(Schema.String)
const encodePattern = Schema.decodeUnknownSync(Schema.Struct({ pattern: Schema.String }))

function globValue(run: RunContext, pattern: string) {
  const glob = new Bun.Glob(pattern)
  // The program waits for the whole list, so `for await`, `await` and a plain loop all take it.
  const scan = Host.fn(([given], { key }) => {
    const options = typeof given === "string" ? { cwd: given } : given
    const { cwd, dot, absolute, onlyFiles } = decodeOptions(readOptions("Bun.Glob.scan", options, OPTIONS))
    const input = {
      pattern, ...(cwd === undefined ? {} : { path: cwd }), ...(dot === undefined ? {} : { dot }),
      ...(absolute === undefined ? {} : { absolute }), ...(onlyFiles === undefined ? {} : { only_files: onlyFiles }),
    }
    return Effect.map(ask(run, key, { name: "Bun.Glob", scriptFunction: true, input }), ({ value }) => {
      const { paths, note } = decodeFound(value)
      if (note !== undefined) run.writeLog(note)
      return paths
    })
  })
  return { pattern, scan, scanSync: scan, match: Host.fn(([name]) => glob.match(name)) }
}

/** `new Bun.Glob(pattern)`. */
export const bunGlob = (run: RunContext) => Host.fn(([pattern]) => {
  if (typeof pattern !== "string") throw new TypeError("Bun.Glob expects a pattern string.")
  return globValue(run, pattern)
}, {
  constructible: true,
  snapshot: { encode: (value) => encodePattern(value).pattern, decode: (pattern) => globValue(run, decodePattern(pattern)) },
})
