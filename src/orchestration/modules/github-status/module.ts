import { githubStatusCursor, githubStatusProtocol } from "../../../protocol/modules/github-status.js"
import { moduleProtocol } from "../../app-service/module-protocol-host.js"
import type { FirstPartyModule } from "../../module-contract/module-catalog.js"
import { createGithubStatusService, githubStatusService } from "./service.js"

/** The header's Pull request and CI readings (PI-INTERACTION-234). It has no
 *  row in Settings, because choosing a reading in the header editor is what
 *  turns its work on. */
export const githubStatusModule = {
  id: "github-status",
  host: "account",
  dependencies: [],
  service: { handle: githubStatusService, create: (services) => createGithubStatusService(services) },
  protocol: moduleProtocol({
    contract: githubStatusProtocol,
    create: (services) => ({
      serve: {
        githubStatusSnapshot: async () => ({
          status: services.modules.get(githubStatusService)?.view() ?? null,
          snapshotPosition: services.snapshotPosition({ kind: "cursor", cursor: githubStatusCursor() }),
        }),
      },
      mutate: {},
      dispose() {},
    }),
  }),
  contributions: [],
} as const satisfies FirstPartyModule
