import { Option, Schema } from "effect"
import type { OwnedCommandRunner } from "../../../../../infra/owned-command.js"

export interface HostOptions {
  readonly run: OwnedCommandRunner
  readonly local?: { readonly platform: NodeJS.Platform; readonly which: (tool: string) => string | null }
  readonly installationId: string
  readonly profile: string
  readonly region: string
  readonly expectedAccount?: string
  readonly signal?: AbortSignal
}

export type Aws = ReturnType<typeof awsCommand>

/** Keep AWS diagnostics, which can include command parameters, out of errors. */
export function awsCommand({ run, region, profile, signal }: HostOptions) {
  function command(service: string, operation: string, args: string[]): Promise<void>
  function command<A>(service: string, operation: string, args: string[], schema: Schema.Codec<A, unknown>): Promise<A>
  async function command<A>(service: string, operation: string, args: string[], schema?: Schema.Codec<A, unknown>) {
    const result = await run(["aws", service, operation, ...args, "--no-cli-pager", "--output", "json", "--profile", profile, "--region", service === "pricing" ? "us-east-1" : region],
      { signal, timeoutMs: operation === "wait" ? 600_000 : 60_000 })
    signal?.throwIfAborted()
    let output = result.stdout
    if (result.exitCode !== 0 || result.timedOut || result.stdoutTruncated) {
      const code = /An error occurred \(([\w.]+)\)/.exec(result.stderr)?.[1]
      if (operation === "describe-stacks" && code === "ValidationError" && /Stack with id .* does not exist/.test(result.stderr)) output = '{"Stacks":[]}'
      else if (operation === "get-command-invocation" && code === "InvocationDoesNotExist") output = '{"Status":"Pending"}'
      else if (operation === "create-stack" && code === "AlreadyExistsException") output = ""
      else throw new Error(`AWS ${service} ${operation} failed (${code ?? (result.timedOut ? "timeout" : "check AWS CLI v2 and your profile sign-in")}). Check ${region} and your permissions before retrying.`)
    }
    if (!schema) return
    const decoded = Schema.decodeUnknownOption(Schema.fromJsonString(schema))(output)
    if (Option.isNone(decoded)) throw new Error(`AWS ${service} ${operation} returned an unreadable response.`)
    return decoded.value
  }
  return command
}
