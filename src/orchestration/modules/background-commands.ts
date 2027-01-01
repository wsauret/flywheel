import type { FirstPartyModule } from "../module-contract/module-catalog.js"


export const backgroundCommandsModule = {
  id: "background-commands",
  headless: { order: 1 },
  dependencies: [],
  producesBackgroundWork: true,
  contributions: [
    { domain: "shellOperations", id: "background", value: { background: true } },
    { domain: "settings", id: "background-commands", value: { control: "binary", topic: "Tools & permissions", heading: "Commands", headingRank: 1, shortcutRank: 160, label: "Background commands", description: "Let shell commands run while the session goes on." } },
  ],
} as const satisfies FirstPartyModule
