import { fileURLToPath } from "node:url"
import { advertisedBashTool, bashShellCommand, createBashDefinition } from "../../agent-runtime/tools/bash/bash.js"
import type { KernelToolDeps } from "../../agent-runtime/tools/kernel-tool-deps.js"
import type { ToolDeclaration } from "../../module-contract/module-seams.js"
import type { FirstPartyModule } from "../../module-contract/module-catalog.js"
import { backgroundShellModuleRequirements } from "../../module-contract/module-requirements.js"
import { foregroundHoldMs } from "../../agent-runtime/tools/kernel-tool-deps.js"
import { canonicalModuleIds, moduleDisabledReason } from "../../../protocol/runtime/module-ids.js"
import { bashProtocol } from "../../../protocol/modules/bash.js"
import { moduleProtocol } from "../../app-service/module-protocol-host.js"
import { fetchDefinition } from "./fetch.js"
import { bashHost, createBashHost, createBashProtocol } from "./protocol.js"

const NO_SHELL = "no session shell runtime available"

/** The line ranker that this agent's own selection holds now, so a module that a person turns off ranks nothing from
 *  the next request, also in a chat tree that keeps the module selection of its start. */
function lineRanker(kernel: KernelToolDeps) {
  return kernel.moduleSnapshot.contributions.flatMap((entry) =>
    entry.domain === "lineRankers" && canonicalModuleIds([entry.module]).every((id) => kernel.capabilities.available(id)) ? [entry.value.create(async () => (await kernel.captureProviderConnection?.())?.connection)] : [])[0]
}

const bash = {
  category: "core",
  action: "shell_exec",
  cloneInheritance: "inherit",
  learningReviewExecutable: false,
  semanticBundle: null,
  personaBaseline: true,
  personaOrder: 0,
  registryOrder: 0,
  registrations: {
    bash: {
      capabilities: [],
      shellCommand: bashShellCommand,
      create: ({ kernel }) => {
        const backgroundOff = backgroundShellModuleRequirements().filter((id) => !kernel.capabilities.available(id))
        const backgroundCommands = backgroundOff.length === 0
        // Every agent of a chat tree gets the same bash bytes, because its shared
        // Claude host fixes them at launch (ARCH-CONTEXT-018). What the tool
        // advertises reads only the tree's capture: its module snapshot, its
        // tree check, its captured persistent-process policy, and its write
        // guard (`SharedTreeCapture`); `headless` is fixed for the whole runtime,
        // and an unattended chat keeps its own engine, so its purpose splits no tree.
        // This agent's own selection and persona decide only which advertised
        // inputs execution refuses, and execution enforces the current write guard.
        const advertisesBackground = kernel.moduleSnapshot.contributions.some((entry) => entry.domain === "shellOperations" && entry.value.background)
        const advertisement = {
          fileEditTool: kernel.fileEditContract ?? "edit",
          writeGuard: kernel.shellWriteGuard,
          mutatingDeclaration: kernel.headless !== true,
          advertised: { background: advertisesBackground, persistence: kernel.persistentProcessesAdvertised, has: kernel.treeCapabilities, unattendedChat: kernel.unattendedTree === true },
        } as const
        // The modules whose advertised part of this tool, its background input, this agent may not use.
        const turnedOff = advertisesBackground && !backgroundCommands ? { turnedOff: backgroundOff } : {}
        const { shell, foregroundBashHold } = kernel
        if (!shell || !foregroundBashHold) return { ...turnedOff, unusable: { tool: advertisedBashTool(advertisement), reason: NO_SHELL } }
        const rankLines = lineRanker(kernel)
        return {
          ...turnedOff,
          tool: createBashDefinition({
            ...advertisement,
            shell,
            foregroundBashHold,
            totalYieldMs: foregroundHoldMs(kernel),
            ...(backgroundCommands ? {} : { backgroundRefusal: moduleDisabledReason(backgroundOff) }),
            persistentProcesses: backgroundCommands && kernel.persistentProcesses === true,
            readOnly: kernel.readOnly === true,
            ...(rankLines ? { rankLines } : {}),
            ...(kernel.enforcedShellWriteGuard ? { enforcedWriteGuard: kernel.enforcedShellWriteGuard } : {}),
          }),
        }
      },
    },
    // An agent with a shell can already reach every address with curl, so a request needs no grant of its own and has no
    // address rule (ARCH-TOOLS-039). Only a GET or a HEAD is safe to send again, and only one without headers or a body,
    // because nothing that crosses a restart holds them.
    "fetch.script": {
      capabilities: [],
      scriptFunction: "fetch",
      safeToRepeat: ({ method, headers, body_bytes }) => (method === "GET" || method === "HEAD") && headers === undefined && body_bytes === undefined,
      create: ({ kernel }) => kernel.shell && kernel.foregroundBashHold ? { tool: fetchDefinition } : { unusable: { tool: fetchDefinition, reason: NO_SHELL } },
    },
  },
} as const satisfies ToolDeclaration

export const bashModule = {
  id: "bash",
  headless: { order: 0 },
  dependencies: [],
  protocol: moduleProtocol({ contract: bashProtocol, create: createBashProtocol }),
  contributions: [
    { domain: "chatHosts", id: "bash", value: { handle: bashHost, create: createBashHost } },
    { domain: "tools", id: "bash", value: { kind: "tool", name: "bash", declaration: bash } },
    // Methods that only a shell can run, such as the worktree lifecycle that the engineering doctrine names (ARCH-STRUCTURE-031).
    { domain: "definitions", id: "bash", value: { kind: "bundle", root: fileURLToPath(new URL("definitions", import.meta.url)) } },
    { domain: "settings", id: "bash", value: { control: "binary", topic: "Tools & permissions", shortcutRank: 190, label: "Bash", description: "Warning: disabling Bash removes subprocess execution." } },
  ],
} as const satisfies FirstPartyModule
