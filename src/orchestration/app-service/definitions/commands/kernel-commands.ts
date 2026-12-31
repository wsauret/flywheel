import type { BuiltInCommandDescriptor, KernelSurface, OffCommandDescriptor } from "../../../../protocol/commands/command-catalog-protocol-types.js"
import { KERNEL_COMMAND_NAMES, SETTINGS_COMMAND_ALIASES, STARTUP_COMMANDS } from "../../../../protocol/commands/command-names.js"
import { NO_COMPACTION_CONTEXT } from "../../../../protocol/runtime/app-service-types.js"
import type { ModuleCommandMetadata, FirstPartyModuleComposition } from "../../../module-contract/module-catalog.js"
import { fastCommand } from "./fast-command.js"

type KernelCommand = ModuleCommandMetadata & {
  readonly opens?: KernelSurface
  /** The modules that give this command something to act on; it runs while
   *  any one of them is on. Absent for a command that always runs. */
  readonly providers?: (modules: FirstPartyModuleComposition) => readonly string[]
}

const top = (rank: number) => ({ group: "top", rank }) as const
const chat = (rank: number) => ({ group: "chat", rank }) as const

/** The commands the kernel itself contributes, declared in the module command
 *  shape so the catalog and the invoke service treat them like any other. They
 *  stay kernel because they act on session lifecycle and client chrome, not on
 *  a selectable capability. Menu ranks interleave with the ranks modules give
 *  their own commands. */
const KERNEL_COMMANDS: readonly KernelCommand[] = [
  { id: "effort", title: KERNEL_COMMAND_NAMES.effort, description: "Change the model and effort of this session or agent", aliases: [], menu: top(20), opens: "models", target: { kind: "transcript-in-view" } },
  fastCommand,
  { id: "model", title: KERNEL_COMMAND_NAMES.model, description: "Choose the model and effort of each role", aliases: [], menu: top(30), opens: "models" },
  { id: "available", title: KERNEL_COMMAND_NAMES.available, description: "Choose which models Flywheel can use", aliases: [], opens: "provider-models" },
  { id: "auth", title: KERNEL_COMMAND_NAMES.auth, description: "Sign in, add an API key, or allow paid use", aliases: SETTINGS_COMMAND_ALIASES.auth, menu: top(40), opens: "settings", target: { kind: "place", place: "authentication" } },
  { id: "settings", title: KERNEL_COMMAND_NAMES.settings, description: "Change how Flywheel looks and works", aliases: ["config"], menu: top(50), opens: "settings" },
  {
    id: "bg",
    title: KERNEL_COMMAND_NAMES.bg,
    description: "Show this session's agents and work in the background",
    aliases: ["tasks"],
    menu: top(70),
    providers: (modules) => modules.backgroundWorkProducerIds,
    opens: "background",
  },
  { id: "status", title: KERNEL_COMMAND_NAMES.status, description: "See the version, model, spend, and project details", aliases: [], menu: top(100), opens: "status" },
  { id: "profile", title: KERNEL_COMMAND_NAMES.profile, description: "Choose the profile for this session or new ones", aliases: [], menu: top(110), opens: "auth-profiles" },
  {
    id: "doctor",
    title: KERNEL_COMMAND_NAMES.doctor,
    description: "Check this machine and say what to repair",
    aliases: [],
    menu: top(120),
    opens: "doctor",
  },
  { id: "header", title: KERNEL_COMMAND_NAMES.header, description: "Choose what the header shows", aliases: SETTINGS_COMMAND_ALIASES.header, opens: "header" },
  { id: "shortcuts", title: KERNEL_COMMAND_NAMES.shortcuts, description: "List keyboard shortcuts", aliases: ["hotkeys", "keybindings"], menu: top(140), opens: "keyboard-shortcuts" },
  { id: "new", title: KERNEL_COMMAND_NAMES.new, description: "Start a new session", aliases: [], menu: chat(10), opens: "new-chat" },
  { id: "sessions", title: KERNEL_COMMAND_NAMES.sessions, description: "Find, open, rename, or delete sessions", aliases: [], menu: chat(20), opens: "sessions" },
  { id: "projects", title: KERNEL_COMMAND_NAMES.projects, description: "List projects, change their folders, or delete their data", aliases: [], opens: "projects" },
  {
    id: "compact",
    title: KERNEL_COMMAND_NAMES.compact,
    description: "Shorten what this session sends to the model",
    aliases: [],
    menu: chat(40),
    reading: "context-window",
    execute: async (host) => {
      if (!host.session) return { kind: "warning", message: "No active session" }
      return await host.session.compact() ? { kind: "none" } : { kind: "warning", message: NO_COMPACTION_CONTEXT }
    },
  },
  { id: "resume", title: KERNEL_COMMAND_NAMES.resume, description: "Continue an interrupted session", aliases: [], menu: chat(50), opens: "resume" },
  { id: "attach", title: KERNEL_COMMAND_NAMES.attach, description: "Add files or photos to your message", aliases: [], menu: chat(60), opens: "attach-files" },
  { id: "find", title: KERNEL_COMMAND_NAMES.find, description: "Search the text of this session or all sessions", aliases: ["search"], menu: chat(70), opens: "find" },
  { id: "copy", title: KERNEL_COMMAND_NAMES.copy, description: "Copy the last answer, or one of its code blocks", aliases: [], menu: chat(75), opens: "copy" },
  {
    id: "fork",
    title: KERNEL_COMMAND_NAMES.fork,
    description: "Copy this session into a new one",
    aliases: [],
    execute: async (host) => {
      if (!host.session) return { kind: "warning", message: "No active session" }
      return { kind: "focus-session", sessionId: await host.session.fork() }
    },
  },
  // A client surface, not a handler: Close session is the published session.close
  // that every client already sends, so it never waits behind a command of
  // the chat and works while the project's runtime is paused.
  { id: "close", title: KERNEL_COMMAND_NAMES.close, description: "Stop this session's work and close it", aliases: [], menu: chat(80), opens: "close-chat" },
  { id: "help", title: KERNEL_COMMAND_NAMES.help, description: "List every command", aliases: [], opens: "commands", menu: { group: "more", rank: 10 } },
  ...STARTUP_COMMANDS,
]

function isOn(command: KernelCommand, modules: FirstPartyModuleComposition): boolean {
  return command.providers === undefined || command.providers(modules).some((id) => modules.enabledModuleIds.includes(id))
}

/** Kernel commands plus every command an enabled module contributes, in
 *  publication order: every command that runs now. This is the one roster
 *  both the catalog descriptors and command invocation read, so a command
 *  executes from exactly the composition that published it. */
export function builtInCommandDeclarations(modules: FirstPartyModuleComposition): readonly ModuleCommandMetadata[] {
  const kernel = KERNEL_COMMANDS.filter((command) => isOn(command, modules)).map(({ providers: _providers, ...command }) => command)
  const contributed = modules.contributions.flatMap((contribution) => contribution.domain === "commands" ? [contribution.value] : [])
  return [...kernel, ...contributed]
}

/** Every command that only a turned-off module provides, with the Settings
 *  names of those modules: a kernel command whose providers are all off, and
 *  each command an installed but disabled module contributes. */
export function offCommandDescriptors(modules: FirstPartyModuleComposition): readonly OffCommandDescriptor[] {
  const label = (moduleId: string): string => {
    for (const contribution of modules.installedContributions) {
      if (contribution.module !== moduleId || contribution.domain !== "settings") continue
      if (contribution.value.control === "binary" || contribution.value.control === "workflow-mode") return contribution.value.label
    }
    return moduleId
  }
  // A command no installed module provides is not off, only absent.
  const kernel = KERNEL_COMMANDS.flatMap(({ id, aliases, providers }) => {
    const installed = providers?.(modules) ?? []
    return installed.length > 0 && !installed.some((moduleId) => modules.enabledModuleIds.includes(moduleId))
      ? [{ id, aliases, modules: installed.map(label) }]
      : []
  })
  const contributed = modules.installedContributions.flatMap((contribution) =>
    contribution.domain === "commands" && !modules.enabledModuleIds.includes(contribution.module)
      ? [{ id: contribution.value.id, aliases: contribution.value.aliases, modules: [label(contribution.module)] }]
      : [])
  return [...kernel, ...contributed]
}

export function builtInCommandDescriptor(command: ModuleCommandMetadata): BuiltInCommandDescriptor {
  const { id, title, description, aliases, menu, reading } = command
  return {
    id, title, description, aliases,
    ...("opens" in command ? { opens: command.opens } : {}),
    ...(command.target === undefined ? {} : { target: command.target }),
    ...(menu === undefined ? {} : { menu }),
    ...(reading === undefined ? {} : { reading }),
  }
}
