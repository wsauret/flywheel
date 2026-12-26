import { Option, Schema } from "effect"
import { errorMessage } from "../../../../infra/diagnostics/error-message.js"

const PATH = "/aws/lambda-microvms/runtime/v1/"
const decodeRun = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ microvmId: Schema.NonEmptyString })))

export interface HooksInput {
  /** The work of a hook that the provider calls while it builds an image. A rejection fails the build. */
  readonly ready: () => Promise<void>
  readonly validate: () => Promise<void>
  /** Takes the provider's identity of this machine, and answers whether it is the machine's. */
  readonly identify: (machine: string) => Promise<boolean>
  /** Whether a previous tool host stored the machine's identity before this process started. */
  readonly startedWithIdentity: boolean
  /** Whether the project's computer opened a connection to this process. */
  readonly isOpen: () => boolean
  /** Takes one line for the build log of the image. */
  readonly report: (line: string) => void
}

/** Answers the hooks by which the cloud provider prepares and starts a machine.
 *
 *  A request does not prove who sent it. Only the original tool host accepts hooks, and only until the project's
 *  computer first connects. A replacement starts with the stored identity and refuses hooks even before reconnection.
 *  An identity received by this process does not block hooks: we cannot assume that the provider calls run last. */
export function createHooks({ ready, validate, identify, startedWithIdentity, isOpen, report }: HooksInput) {
  const steps = new Map<string, "running" | "done" | "failed">()

  /** The provider asks again while the answer is 503, and it wants each answer at once. */
  const step = (name: string, work: () => Promise<void>): Response => {
    const state = steps.get(name)
    if (state === undefined) {
      steps.set(name, "running")
      const startedAt = performance.now()
      const end = (outcome: "done" | "failed", detail = ""): void => {
        steps.set(name, outcome)
        report(`flywheel ${name} ${outcome} after ${Math.round(performance.now() - startedAt)} ms${detail && `: ${detail}`}`)
      }
      void work().then(() => { end("done") }, (error: unknown) => { end("failed", errorMessage(error)) })
    }
    return new Response(null, { status: state === "done" ? 200 : state === "failed" ? 500 : 503 })
  }

  /** The answer to a hook, or undefined for another request. */
  return async (request: Request): Promise<Response | undefined> => {
    const { pathname } = new URL(request.url)
    if (!pathname.startsWith(PATH)) return undefined
    if (request.method !== "POST") return new Response(null, { status: 405 })
    if (startedWithIdentity || isOpen()) return new Response(null, { status: 409 })
    switch (pathname.slice(PATH.length)) {
      case "ready": return step("ready", ready)
      case "validate": return step("validate", validate)
      case "run": {
        const machine = Option.getOrUndefined(decodeRun(await request.text()))?.microvmId
        return new Response(null, { status: machine === undefined ? 400 : await identify(machine) ? 200 : 409 })
      }
      default: return new Response(null, { status: 404 })
    }
  }
}