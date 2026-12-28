import { Option, Schema } from "effect"

const LINE_FEED = 10
const decoder = new TextDecoder("utf-8", { fatal: true })

type AccountLineRead<Line> =
  | { readonly kind: "lines"; readonly lines: readonly Line[] }
  /** The connection carries no such stream: the service refused it, or it sent what this build cannot read. */
  | { readonly kind: "failed"; readonly error: string; readonly lines: readonly Line[] }

/** Reads the answers of an attach that streams rows until it closes: each
 *  chunk yields the lines that it completed, in order. A line of a kind that
 *  this build does not know is passed over, so a newer service can add one.
 *  `failed` is the last answer, with the lines before it. */
export interface AccountLineReader<Line> {
  readonly push: (chunk: Uint8Array) => AccountLineRead<Line>
}

/** `stream` is the `flywheel` tag of each line, and `name` names the stream in
 *  a failure. `kinds` are the line kinds that `schema` knows, and no line of
 *  the stream is longer than `maxBytes`. */
export function createAccountLineReader<Line>(options: { readonly stream: string; readonly name: string; readonly kinds: ReadonlySet<unknown>; readonly schema: Schema.Codec<Line>; readonly maxBytes: number }): AccountLineReader<Line> {
  const decode = Schema.decodeUnknownOption(options.schema)
  let buffered = new Uint8Array(0)
  let failure: string | undefined
  return {
    push(chunk) {
      const lines: Line[] = []
      const fail = (error: string): AccountLineRead<Line> => {
        failure = error
        return { kind: "failed", error, lines }
      }
      if (failure !== undefined) return fail(failure)
      const joined = new Uint8Array(buffered.length + chunk.length)
      joined.set(buffered)
      joined.set(chunk, buffered.length)
      let start = 0
      for (let end = joined.indexOf(LINE_FEED); end >= 0; end = joined.indexOf(LINE_FEED, start)) {
        if (end - start > options.maxBytes) return fail(`${options.name} line exceeds the protocol bound`)
        const value = parseLine(joined.subarray(start, end))
        start = end + 1
        if (value?.flywheel === "account.attach.failed" && typeof value.error === "string") return fail(value.error)
        if (value?.flywheel !== options.stream) return fail(`${options.name} line is malformed`)
        if (!options.kinds.has(value.kind)) continue
        const line = Option.getOrUndefined(decode(value))
        if (line === undefined) return fail(`${options.name} line is malformed`)
        lines.push(line)
      }
      buffered = joined.slice(start)
      if (buffered.length > options.maxBytes) return fail(`${options.name} line exceeds the protocol bound`)
      return { kind: "lines", lines }
    },
  }
}

interface UnknownLine {
  readonly [key: string]: unknown
}

function parseLine(bytes: Uint8Array): UnknownLine | undefined {
  try {
    const value: unknown = JSON.parse(decoder.decode(bytes))
    return isRecord(value) ? value : undefined
  } catch {
    return undefined
  }
}

function isRecord(value: unknown): value is UnknownLine {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
