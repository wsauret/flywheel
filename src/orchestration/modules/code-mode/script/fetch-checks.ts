// Copied from opencode packages/core/src/codemode/fetch.ts:27-41 and 44-50 at
// 29036a10c1ef18dee729fa3b8f4ff54dedc5908e (MIT, THIRD-PARTY-NOTICES.md). The exact slices are in the tests. Edits: the
// two checks are one function, whose options are not typed before it checked them; the Blob case is gone, because the
// interpreter has no Blob; the comments on permission rules give the reason that holds here; and a URL that is not
// absolute, or that has another protocol than http and https, is refused.
import { Effect } from "effect"

/** The options of one `fetch` call as the program gave them. Empty bytes stand for a file from `Bun.file()`. */
interface Init {
  readonly body?: unknown
  readonly signal?: unknown
}

/** Checks the parts of a request that `Request` does not check, and gives the URL without its fragment. */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- boundary: the URL that model-written Code Mode code passes
export const checkedUrl = (input: unknown, init: Init) =>
  Effect.gen(function* () {
    if (
      typeof init.body === "object" &&
      init.body !== null &&
      !(init.body instanceof Uint8Array) &&
      !(init.body instanceof ArrayBuffer) &&
      !(init.body instanceof URLSearchParams)
    )
      return yield* Effect.fail(
        new TypeError(
          "A fetch body must be a string, a Uint8Array, an ArrayBuffer, URLSearchParams, or a file from Bun.file().",
        ),
      )
    if (init.signal !== undefined && init.signal !== null && !(init.signal instanceof AbortSignal))
      return yield* Effect.fail(new TypeError("fetch signal must be an AbortSignal."))
    const url = String(input).split("#")[0] ?? ""
    const parsed = URL.parse(url)
    if (parsed?.protocol === "file:")
      return yield* Effect.fail(new Error("fetch cannot be used for filesystem access."))
    // The URL is recorded, and a password in it would be too.
    if (parsed?.username || parsed?.password)
      return yield* Effect.fail(new TypeError("fetch cannot be used with credentials in the URL."))
    if (parsed?.protocol !== "http:" && parsed?.protocol !== "https:")
      return yield* Effect.fail(new TypeError("fetch needs an absolute http or https URL."))
    return url
  })
