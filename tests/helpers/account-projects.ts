import { mock } from "bun:test"

import type { AccountProjects } from "../../src/protocol/client/projects/account-projects-reader.js"
import { encodeAccountProjectLine, type AccountProjectLine, type AccountProjectRow } from "../../src/protocol/rpc/account-projects.js"
import type { AccountProjectAnswer, AccountProjectRequest } from "../../src/protocol/runtime/project-acts.js"

/** A project of the Projects view: asleep, with its data in the Flywheel folder, and not measured. */
export function projectRow(id: string, fields: Partial<AccountProjectRow> = {}): AccountProjectRow {
  return {
    id, label: id, root: `/home/me/work/${id}`, folderGone: false, unlisted: false, lastUsedAt: 1, state: { kind: "asleep" },
    data: { directory: `/home/me/.flywheel/projects/${id}-1a2b3c4d`, moved: true }, ...fields,
  }
}

/** The account service's side of the Projects view. `send` writes lines to the
 *  open connection, and each request waits until the test answers it. */
export function fakeAccountProjects() {
  const connections: { readonly receive: (chunk: Uint8Array) => void; readonly signal: AbortSignal }[] = []
  const requests: AccountProjectRequest[] = []
  const waiting: PromiseWithResolvers<AccountProjectAnswer>[] = []
  const service: AccountProjects = {
    connect: (receive, signal) => {
      connections.push({ receive, signal })
      return new Promise((resolve) => { signal.addEventListener("abort", () => resolve(), { once: true }) })
    },
    request: mock((request) => {
      requests.push(request)
      const answer = Promise.withResolvers<AccountProjectAnswer>()
      waiting.push(answer)
      return answer.promise
    }),
  }
  const send = (...lines: readonly AccountProjectLine[]): void => {
    connections.at(-1)?.receive(new TextEncoder().encode(lines.map(encodeAccountProjectLine).join("")))
  }
  const next = (): PromiseWithResolvers<AccountProjectAnswer> => {
    const answer = waiting.shift()
    if (answer === undefined) throw new Error("no request waits for an answer")
    return answer
  }
  return {
    service, requests, send,
    /** Names every project of a connection. */
    list: (...rows: readonly AccountProjectRow[]) => { send(...rows.map((project) => ({ kind: "project", project }) as const), { kind: "ready" }) },
    /** How many connections are open now. */
    open: () => connections.filter(({ signal }) => !signal.aborted).length,
    answer: async (answer: AccountProjectAnswer) => { next().resolve(answer); await Bun.sleep(0) },
    fail: async (message: string) => { next().reject(new Error(message)); await Bun.sleep(0) },
  }
}