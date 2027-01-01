import type { FirstPartyModule } from "../../module-contract/module-catalog.js";
import { createSpotlightRankers } from "./ranker.js";

export const spotlightModule = {
  id: "spotlight",
  headless: { order: 3 },
  dependencies: ["provider-omp-pass"],
  contributions: [
    { domain: "lineRankers", id: "spotlight", value: { create: createSpotlightRankers() } },
    { domain: "settings", id: "spotlight", value: { control: "binary", topic: "Tools & permissions", heading: "Commands", headingRank: 4, shortcutRank: 190, label: "Stencil Spotlight", description: "Send long command output to Stencil Cloud for ranking. Needs an OMP Pass." } },
  ],
} as const satisfies FirstPartyModule;
