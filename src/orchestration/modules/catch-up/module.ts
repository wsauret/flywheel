import { catchUpDomain, catchUpProtocol } from "../../../protocol/modules/catch-up/index.js"
import { sessionDomainCursor } from "../../../protocol/runtime/runtime-ui-protocol-types.js"
import { moduleProtocol } from "../../app-service/module-protocol-host.js"
import { CATCH_UP_ROLE_ID } from "../../config/roles.js"
import type { FirstPartyModule } from "../../module-contract/module-catalog.js"
import { CatchUpFactSchemas } from "./facts.js"
import { catchUpService, createCatchUpService } from "./service.js"
import { WRITE_CATCH_UP_TASK } from "./write-request.js"

/** What happened in a session while the person was away (PI-INTERACTION-333). No conversation holds it, and no agent
 *  reads it (PI-INTERACTION-334). Only the account service composes it, so a headless run writes none. */
export const catchUpModule = {
  id: "catch-up",
  host: "account",
  dependencies: [],
  service: { handle: catchUpService, create: (services) => createCatchUpService(services) },
  protocol: moduleProtocol({
    contract: catchUpProtocol,
    create: ({ modules, snapshotPosition }) => ({
      serve: {
        async catchUpSnapshot({ sessionId }) {
          const position = () => snapshotPosition({ kind: "cursor", cursor: sessionDomainCursor(catchUpDomain.domain, sessionId) })
          return await modules.get(catchUpService)?.snapshot(sessionId, position) ?? { view: null, snapshotPosition: position() }
        },
      },
      mutate: {
        async "catch-up.dismiss"({ sessionId, id }) {
          await modules.get(catchUpService)?.dismiss(sessionId, id)
          return { ok: true }
        },
      },
      dispose() {},
    }),
  }),
  facts: { prefixes: ["catch_up."], sessionSchemas: () => CatchUpFactSchemas },
  contributions: [
    { domain: "projectTasks", id: WRITE_CATCH_UP_TASK, value: { run: async (...task) => await (await import("./write-task.js")).writeCatchUpTask.run(...task) } },
    { domain: "modelRoles", id: "catch-up", value: [CATCH_UP_ROLE_ID] },
    { domain: "settings", id: "catch-up", value: { control: "binary", topic: "Sessions & storage", heading: "Work in a session", shortcutRank: 192, label: "Catch-up", keywords: "summary away return", description: "Show what happened in a session when you return after an hour." } },
  ],
} as const satisfies FirstPartyModule
