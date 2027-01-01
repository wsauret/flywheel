import type { PanelSettings } from "../src/client/session-settings.js"
import { fakePanelSettings } from "../src/app/client-context-fixture.js"
import { modulesView } from "../../tests/helpers/runtime-views.js"

/** One published selection for the Settings sheet and the slash panel. The
 *  provider's numeric option belongs to a different topic than its switch. */
export function mixedPanelSettings(): PanelSettings {
  const steps = { control: "config-number-list", section: "synthetic", key: "steps", min: 1, max: 9, defaultValue: [1], label: "Steps", description: "A list", topic: "Tools & permissions", heading: "Commands" } as const
  const limit = { providerId: "copilot", key: "limit", label: "Copilot limit", description: "Usage limit", min: 0, max: 1000, off: 0 } as const
  const enabled = { installed: true, effective: true, dependencies: [] } as const
  const modules = [
    { ...enabled, id: "workflows", setting: { control: "workflow-mode", topic: "Agents & workflows", heading: "Delegation", label: "Workflows", description: "Run workflows" } },
    { ...enabled, id: "bash", setting: { control: "binary", topic: "Tools & permissions", heading: "Commands", shortcutRank: 190, label: "Bash", description: "Shell" }, configSettings: [steps] },
    { ...enabled, id: "provider-github-copilot", setting: { control: "binary", topic: "Accounts & models", heading: "Providers", shortcutRank: 220, label: "GitHub Copilot", providerId: "copilot", providerKind: "model", description: "Serve models" }, providerSettings: [{ ...limit, control: "number", topic: "Usage & costs", defaultValue: 0 }] },
    { ...enabled, id: "remote", setting: { control: "binary", topic: "Remote devices", shortcutRank: 250, label: "Enable remote access", description: "Access this machine" } },
    { ...enabled, id: "subagents", setting: { control: "binary", topic: "Agents & workflows", heading: "Delegation", shortcutRank: 160, label: "Subagents", description: "Delegate work" } },
    { ...enabled, id: "web", setting: { control: "binary", topic: "Tools & permissions", heading: "Web search", shortcutRank: 160, label: "Web search", description: "Search the web" } },
    { ...enabled, id: "web-exa", setting: { control: "binary", topic: "Tools & permissions", heading: "Web search", shortcutRank: 210, label: "Exa web search", providerId: "exa", providerKind: "web-search", description: "Search with Exa" } },
  ] as const
  const moduleIds = modules.map((module) => module.id)
  return fakePanelSettings({
    capabilities: { ...modulesView(), capabilities: moduleIds, moduleIds, modules },
    moduleIds, capabilitiesOn: modules.length, capabilitiesTotal: modules.length,
    moduleSettings: [{ ...steps, value: [1, 2] }], providerSettings: [{ ...limit, value: 100 }],
  })
}
