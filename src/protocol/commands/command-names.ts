import type { BuiltInCommandDescriptor, KernelSurface } from "./command-catalog-protocol-types.js"

/** The one name of each kernel command, keyed by its id (PI-INTERACTION-081,
 *  ARCH-PROTOCOL-037). The runtime publishes it as the command's title, and
 *  every client heads the surface the command opens with it, so the menu
 *  entry and the screen it opens read the same. A module command's name
 *  sits beside its id in the module's protocol file. */
export const KERNEL_COMMAND_NAMES = {
  effort: "Effort",
  fast: "Fast mode",
  model: "Models",
  available: "Available models",
  auth: "Authentication",
  settings: "Settings",
  bg: "Background work",
  status: "Status",
  profile: "Active profile",
  doctor: "Doctor",
  shortcuts: "Keyboard shortcuts",
  new: "New session",
  sessions: "Sessions",
  compact: "Compact session",
  resume: "Resume",
  attach: "Attach files",
  find: "Find in transcripts",
  copy: "Copy answer",
  fork: "Fork session",
  close: "Close session",
  help: "Commands",
  theme: "Theme",
  header: "Header",
  font: "Font",
  clear: "Clear",
  restart: "Restart",
  exit: "Exit",
} as const

/** The terminal accepts input before its first catalog arrives. These kernel
 *  surfaces stay reachable then, including recovery when the read stalls. */
export const STARTUP_COMMANDS = [
  { id: "theme", title: KERNEL_COMMAND_NAMES.theme, description: "Switch theme", aliases: [], opens: "theme" },
  { id: "font", title: KERNEL_COMMAND_NAMES.font, description: "Check or install the recommended terminal font: status, install, dismiss, or reset", aliases: [], opens: "font" },
  { id: "clear", title: KERNEL_COMMAND_NAMES.clear, description: "Open a new session tab", aliases: ["reset"], opens: "clear" },
  { id: "restart", title: KERNEL_COMMAND_NAMES.restart, description: "Restart Flywheel in place and keep your tabs, drafts, and running work", aliases: [], opens: "restart" },
  { id: "exit", title: KERNEL_COMMAND_NAMES.exit, description: "Exit Flywheel", aliases: ["quit"], opens: "exit" },
] as const satisfies readonly (BuiltInCommandDescriptor & { readonly opens: KernelSurface })[]

/** Words that find a command in a search although neither its name nor its description says them. */
export const COMMAND_SEARCH_WORDS = {
  new: "chats", sessions: "chats", compact: "chats conversation", fork: "chats conversation", close: "chats", clear: "chats",
} as const satisfies { [K in keyof typeof KERNEL_COMMAND_NAMES]?: string }

/** Aliases shared by command publication and the Settings destinations they find. */
export const SETTINGS_COMMAND_ALIASES = {
  auth: ["login"],
  header: ["statusline"],
} as const satisfies { [K in keyof typeof KERNEL_COMMAND_NAMES]?: readonly string[] }
