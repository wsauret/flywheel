import type { RuntimeTool } from "../agent-runtime/tools/types.js"
import type { ToolDeclaration, ToolRegistration } from "../module-contract/module-seams.js"
import { globFilesDefinition } from "../agent-runtime/tools/search/glob-files.js"
import { listDefinition } from "../agent-runtime/tools/search/list.js"
import { searchDefinition } from "../agent-runtime/tools/search/search.js"
import type { FirstPartyModule } from "../module-contract/module-catalog.js"

/** `summary` gives the tool a short form on an unattended tree, whose agents rarely call it (ARCH-CONTEXT-038). */
function declaration(tool: RuntimeTool, order: number, summary: string, scriptForms: { readonly [id: string]: ToolRegistration } = {}): ToolDeclaration {
  return {
    shortForm: { trees: "unattended", summary },
    category: "core",
    action: tool.action,
    cloneInheritance: "inherit",
    learningReviewExecutable: false,
    semanticBundle: "file-media",
    personaBaseline: true,
    personaOrder: order,
    registryOrder: order,
    registrations: { [tool.name]: { capabilities: [], safeToRepeat: true, create: () => ({ tool }) }, ...scriptForms },
  }
}

export const discoveryModule = {
  id: "discovery",
  dependencies: [],
  contributions: [
    { domain: "tools", id: "list", value: { kind: "tool", name: "list", declaration: declaration(listDefinition, 2, "List file and directory paths, shallow or by glob pattern.", {
      glob_files: { capabilities: [], scriptFunction: "Bun.Glob", safeToRepeat: true, create: () => ({ tool: globFilesDefinition }) },
    }) } },
    { domain: "tools", id: "search", value: { kind: "tool", name: "search", declaration: declaration(searchDefinition, 5, "Search file contents with ripgrep regex or literal patterns.") } },
    { domain: "settings", id: "discovery", value: { control: "binary", topic: "Tools & permissions", heading: "Files", shortcutRank: 190, label: "File search", description: "Let agents search files and list folders." } },
  ],
} as const satisfies FirstPartyModule
