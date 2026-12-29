import { Redacted, Schema } from "effect"
import type { RuntimeIdentity } from "./runtime-identity-record.js"
import type { ProjectOffers } from "../../protocol/client/projects/add-project.js"
import { AddProjectResultSchema, ProjectOfferSchema, TypedFoldersSchema, type ProjectOfferRequest } from "../../protocol/runtime/project-offers.js"
import { encodeAccountAttach, createAccountModuleAnswerReader, type AccountModuleAnswerHandler } from "../../protocol/runtime/account-attach.js"

/** Use one caller id across this terminal's short requests. The same answer
 *  stream as a module request carries a line per offer, or one result. */
export function terminalProjectOffers(socketPath: string, credential: Redacted.Redacted<string>, ensure: () => Promise<RuntimeIdentity | undefined>): ProjectOffers {
  const caller = crypto.randomUUID()
  async function askOffers<T>(request: ProjectOfferRequest, schema: Schema.Codec<T>): Promise<T> {
    await ensure()
    const preface = encodeAccountAttach({ intent: "offers", caller, request, credential: Redacted.value(credential) })
    const answers: unknown[] = []
    await requestAccountModule(socketPath, new TextEncoder().encode(preface), (value) => { answers.push(value) })
    return Schema.decodeUnknownSync(schema)(request.kind === "read" ? answers : answers[0])
  }

  return {
    read: () => askOffers({ kind: "read" }, Schema.Array(ProjectOfferSchema)),
    folders: (path) => askOffers({ kind: "folders", path }, TypedFoldersSchema),
    add: (choice) => askOffers(choice, AddProjectResultSchema),
  }
}

/** One `module` attach: writes its preface and reads answers until the
 *  service ends the request. A close before the first byte cannot say why on
 *  the wire: a service closes an attach it refuses, and one that accepted the
 *  request and then exited closes the same way. */
export function requestAccountModule(socketPath: string, preface: Uint8Array, onAnswer: AccountModuleAnswerHandler): Promise<void> {
  const reader = createAccountModuleAnswerReader()
  return new Promise((resolve, reject) => {
    let settled = false
    let answered = false
    const finish = (socket: { end(): void } | undefined, error?: unknown): void => {
      if (settled) return
      settled = true
      socket?.end()
      if (error === undefined) resolve()
      else reject(error)
    }
    void Bun.connect({
      unix: socketPath,
      socket: {
        open(socket) { socket.write(preface) },
        data(socket, chunk) {
          answered = true
          try {
            for (const event of reader.push(chunk)) {
              if (event.kind === "answer") onAnswer(event.payload)
              else finish(socket, event.kind === "failed" ? new Error(event.error) : undefined)
            }
          } catch (error) {
            // An answer the caller cannot read ends the request with its reason.
            finish(socket, error)
          }
        },
        error(socket, error) { finish(socket, error) },
        close() {
          finish(undefined, new Error(answered
            ? "The account service closed before it ended the request."
            : "The account service closed before it answered."))
        },
      },
    }).catch((error: unknown) => { finish(undefined, error) })
  })
}
