import { REVIEW_SURFACE, reviewProtocol } from "../../../protocol/modules/review/index.js"
import { moduleProtocol } from "../../app-service/module-protocol-host.js"
import type { FirstPartyModule } from "../../module-contract/module-catalog.js"
import { ReviewFactSchemas } from "./facts.js"
import { createReviewProtocol } from "./protocol.js"
import { createReviewService, reviewService } from "./service.js"

export const reviewModule = {
  id: "review",
  dependencies: [],
  service: { handle: reviewService, create: createReviewService },
  observers: [{ seam: "repository", observer: (modules) => modules.get(reviewService)?.ownership }],
  protocol: moduleProtocol({ contract: reviewProtocol, create: createReviewProtocol }),
  facts: {
    prefixes: ["review."],
    sessionSchemas: () => ReviewFactSchemas,
    folders: ["review.source.recorded", "review.checkout.unclaimed", "review.commits.unclaimed"]
      .flatMap(type => [{ type, path: ["checkout"] }, { type, path: ["commonDir"] }]),
  },
  contributions: [
    { domain: "commands", id: "review", value: {
      id: "review",
      title: "Review",
      description: "Read this session's changes and comment on lines",
      aliases: [],
      menu: { group: "chat", rank: 65 },
      opens: REVIEW_SURFACE,
    } },
    { domain: "settings", id: "review", value: {
      control: "binary", topic: "Sessions & storage", heading: "Work in a session", shortcutRank: 195, label: "Review",
      description: "Track this session's Git changes and send comments with /review.",
    } },
  ],
} as const satisfies FirstPartyModule
