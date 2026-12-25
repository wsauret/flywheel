import { Option, Schema } from "effect"
import { exactStruct } from "../../../infra/guards/exact-struct.js"
import type { OwnedCommandResult } from "../../../infra/owned-command.js"
import { redactDeep } from "../../../infra/redact-secrets.js"
import { isAppSurface, qualifiedRef, screenshotFile } from "./actions.js"
import { controlLine, counted, type ControlNode } from "./reading.js"

const name = Schema.NonEmptyString
const strings = Schema.Array(Schema.String)
const optionalName = Schema.optionalKey(name)
const optionalText = Schema.optionalKey(Schema.String)
const optionalFlag = Schema.optionalKey(Schema.Boolean)
const optionalCount = Schema.optionalKey(Schema.Natural)
const windowInfo = Schema.Struct({
  id: name, title: Schema.String, app_name: Schema.String, is_focused: Schema.Boolean, accessible: Schema.Boolean,
  minimized: optionalFlag, visible: optionalFlag,
})
// `unclassified` holds the kinds of surface that the program could not look for.
const surface = Schema.Struct({
  id: name, type: name, title: optionalText, item_count: optionalCount, unclassified: Schema.optionalKey(strings),
})
const permission = Schema.Struct({ state: Schema.Literals(["granted", "denied", "not_required", "unknown"]) })
const status = Schema.Struct({
  platform: Schema.Literals(["linux", "windows", "macos"]),
  permissions: Schema.Struct({ accessibility: permission, automation: permission, screen_recording: permission }),
  session: Schema.optionalKey(Schema.Struct({
    state: optionalName, display: optionalName, routes: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  })),
  supported_surfaces: strings,
})

const snapshotId = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9_-]{3,64}$/))
const control = {
  role: name, ref_id: Schema.optionalKey(Schema.NullOr(qualifiedRef)), name: optionalText,
  value: Schema.optionalKey(Schema.NullOr(Schema.String)), states: Schema.optionalKey(strings),
}
const node: Schema.Codec<ControlNode> = Schema.Struct({
  ...control,
  description: optionalText, hint: optionalText, placeholder: optionalText, subrole: optionalText, role_description: optionalText,
  native_id: Schema.optionalKey(Schema.Struct({ kind: name, value: Schema.String })),
  children_count: optionalCount, subtree_truncated: optionalFlag, row_count: optionalCount, column_count: optionalCount,
  children: Schema.optionalKey(Schema.Array(Schema.suspend(() => node))),
})
// `truncated` says that controls are missing. The program's `complete` is also false when only the identity of refs is unproven.
const snapshot = Schema.Struct({
  app: Schema.String, window: Schema.optionalKey(Schema.Struct({ id: name, title: Schema.String })), snapshot_id: snapshotId,
  truncated: optionalFlag, identity_unproven_reason: optionalText, tree: node,
})
export type Snapshot = typeof snapshot.Type
const find = Schema.Struct({
  snapshot_id: Schema.optionalKey(snapshotId), total_matches: Schema.Natural, truncated: Schema.Boolean, roles_present: Schema.optionalKey(strings),
  matches: Schema.Array(Schema.Struct({ ...control, path: strings })),
})
const pixels = Schema.Int.check(Schema.isGreaterThan(0))
const screenshot = Schema.Struct({
  format: Schema.Literal("png"), path: Schema.Literal(screenshotFile),
  width: pixels, height: pixels, scale_factor: Schema.Finite.check(Schema.isGreaterThan(0)),
})

// The pinned CLI never reports verified delivery as safe to retry. Reject conflicting evidence.
const disposition = Schema.Union([
  Schema.Struct({ delivery: Schema.Literal("not_delivered"), retry: Schema.Literal("safe") }),
  Schema.Struct({ delivery: Schema.Literals(["delivered_verified", "delivered_unverified"]), retry: Schema.Literal("unsafe") }),
])
const action = Schema.Struct({
  disposition, surfaces: Schema.optionalKey(Schema.Array(surface)), details: Schema.optionalKey(Schema.Struct({ surfaces: optionalName })),
})
const failure = Schema.Struct({
  code: name, message: name,
  disposition: Schema.Union([
    disposition,
    Schema.Struct({ delivery: Schema.Literal("delivery_uncertain"), retry: Schema.Literal("unsafe") }),
    Schema.Struct({ delivery: Schema.Literal("unknown"), retry: Schema.Literal("unknown") }),
  ]),
  details: Schema.optionalKey(Schema.Struct({ kind: optionalName, display_unavailable: optionalName })),
})

// A response has exactly one of data or error. Nested fields project only the observations the agent needs.
const version = Schema.Literal("2.7")
function success<Command extends Schema.Constraint, Data extends Schema.Constraint>(command: Command, data: Data) {
  return exactStruct(Schema.Struct({ version, ok: Schema.Literal(true), command, data }))
}
const response = Schema.Union([
  exactStruct(Schema.Struct({ version, ok: Schema.Literal(false), command: name, error: failure })),
  success(Schema.Literal("status"), status),
  success(Schema.Literal("list-apps"), Schema.Struct({
    complete: optionalFlag, apps: Schema.Array(Schema.Struct({ name: Schema.String, presentation: optionalName })),
  })),
  success(Schema.Literal("list-windows"), Schema.Array(windowInfo)),
  success(Schema.Literal("list-surfaces"), Schema.Struct({ surfaces: Schema.Array(surface) })),
  success(Schema.Literal("snapshot"), snapshot),
  success(Schema.Literal("find"), find),
  success(Schema.Literal("wait"), Schema.Struct({
    snapshot_id: snapshotId, found: Schema.Literal(true), text: Schema.String, role: Schema.NullOr(name), ref: Schema.NullOr(qualifiedRef),
  })),
  success(Schema.Literal("screenshot"), screenshot),
  success(Schema.Literals(["click", "mouse-click", "focus", "focus-window", "check", "uncheck", "type", "set-value", "select", "scroll", "press"]), action),
])
const decodeResponse = Schema.decodeUnknownOption(response)

/** A successful reply of the program, with every text masked. */
export type Reply = Extract<typeof response.Type, { readonly ok: true }>

/** Why there is no successful reply. */
export interface Failure {
  readonly ok: false
  /** Sentences that are safe to show: never stderr, unparsed output, or image data. */
  readonly reason: string
  readonly remedy?: string
  /** The program's own code. Undefined when the program reported no failure that can be read. */
  readonly code?: string
  /** What the program says about delivery. Undefined when nothing can be said about it. */
  readonly delivery?: typeof failure.Type["disposition"]["delivery"]
}

/** The answer when a reply contradicts itself, its command, or its exit code. */
export const INCONSISTENT: Failure = { ok: false, reason: "Invalid or inconsistent desktop response." }

const setup = {
  macos: "Use an unlocked graphical login. In System Settings > Privacy & Security, check Accessibility and, for screenshots, Screen Recording for the requesting process.",
  windows: "Run Flywheel in the same signed-in, unlocked desktop session as the app. An elevated app may block control from a lower privilege level.",
  linux: "Check that the Flywheel service has the graphical login's DISPLAY or WAYLAND_DISPLAY, XAUTHORITY for X11, and session bus for AT-SPI. If missing, restore the login environment and restart the service. Wayland can restrict capture and input.",
}

function remedyFor(command: string, { code, details }: typeof failure.Type, platform: NodeJS.Platform): string | undefined {
  if (details?.display_unavailable || details?.kind === "native_window_unproven") return setup.linux
  switch (code) {
    case "STALE_REF":
    case "SNAPSHOT_NOT_FOUND":
    case "AMBIGUOUS_TARGET": return "Take a new snapshot in this agent and identify the exact target."
    case "POLICY_DENIED": return "Do not switch to foreground unless the person explicitly requested it."
    case "TREE_TOO_LARGE": return "Use find or an interactive snapshot to narrow the result."
    case "PERM_DENIED":
    case "PLATFORM_NOT_SUPPORTED": return setup[platform === "darwin" ? "macos" : platform === "win32" ? "windows" : "linux"]
  }
  if (command === "type") return "This field may not accept typed text in the background. Use fill with its complete new text."
  if (command === "mouse-click" && code === "INVALID_ARGS") return "The point is outside the window. Choose a point inside the window in your last picture."
  return undefined
}

function reportedFailure(command: string, error: typeof failure.Type, platform: NodeJS.Platform): Failure {
  const { code, message, disposition: { delivery } } = error
  if (command === "press" && code === "POLICY_DENIED" && message.endsWith("; pass --force to override")) {
    return { ok: false, reason: `${code}: This shortcut is blocked.`, remedy: "Leave it to the person.", code, delivery }
  }
  return { ok: false, reason: sentence(`${code}: ${message}`), remedy: remedyFor(command, error, platform), code, delivery }
}

/** Decodes what one process of the program answered to `command`. */
export function decodeAnswer(command: string, result: OwnedCommandResult, platform: NodeJS.Platform): Reply | Failure {
  if (result.timedOut) return { ok: false, reason: "Computer use timed out." }
  if (result.stdoutTruncated) return { ok: false, reason: "The desktop response was too large. Narrow the observation." }
  let raw: unknown
  try {
    raw = JSON.parse(result.stdout)
  } catch {
    return { ok: false, reason: "No readable desktop response." }
  }
  const decoded = decodeResponse(raw)
  if (Option.isNone(decoded) || decoded.value.command !== command || decoded.value.ok !== (result.exitCode === 0)) return INCONSISTENT
  // Escaped whitespace can hide credential boundaries. Mask decoded text before it becomes a line.
  const masked = redactDeep(decoded.value)
  return masked.ok ? masked : reportedFailure(command, masked.error, platform)
}

/** `text` with one full stop at its end. The program ends only some of its messages with one. */
function sentence(text: string): string {
  return text.endsWith(".") ? text : `${text}.`
}

function sentences(...parts: readonly (string | undefined)[]): string {
  return parts.filter((part) => part !== undefined).join(" ")
}

/** What a failed reading says. It never speaks of delivery, because a reading sends nothing. */
export function readingFailure({ reason, remedy }: Failure): string {
  return sentences(reason, remedy)
}

const DELIVERED = {
  delivered_verified: "Done. The program confirmed the effect.",
  delivered_unverified: "Sent. The program could not confirm the effect.",
  not_delivered: "Nothing was sent, because the app was already in that state.",
}

function deliveredText({ disposition: { delivery }, surfaces = [], details }: typeof action.Type): string {
  return sentences(
    DELIVERED[delivery],
    surfaces.length > 0 ? `Now open: ${surfaces.map(surfaceLine).join(", ")}. Read it with snapshot and its surface before you act behind it.` : undefined,
    details?.surfaces === "not_read" ? "It could not check for an open menu or dialog, so call surfaces." : undefined,
  )
}

/** How an action ended, and whether it can have reached the app. */
export function actionEnd(answer: Reply | Failure) {
  if (answer.ok && "disposition" in answer.data) {
    return { text: deliveredText(answer.data), reached: answer.data.disposition.delivery !== "not_delivered" }
  }
  // A reply without a disposition says nothing about an action.
  const { reason, remedy, delivery } = answer.ok ? INCONSISTENT : answer
  const reached = delivery !== "not_delivered"
  return { text: sentences(reason, reached ? "It may have reached the app." : "Nothing was sent.", remedy), reached }
}

function titled(id: string, title: string | undefined): string {
  return title ? `${id} ${JSON.stringify(title)}` : id
}

function surfaceLine({ id, type, title, item_count: items }: typeof surface.Type): string {
  return `${type} ${titled(id, title)}${items === undefined ? "" : ` (${counted(items, "item")})`}`
}

/** The window that a reading was asked for, with its live title. */
export function windowName(windowId: string, { window }: Snapshot): string {
  return titled(windowId, window?.title)
}

/** The first line of a reading. A menu can belong to an app and to no window. */
export function snapshotHeader({ app, window }: Snapshot): string {
  return window ? `Window ${titled(window.id, window.title)} of ${JSON.stringify(app)}` : JSON.stringify(app)
}

/** What the lines of a reading cannot show by themselves. */
export function readingNotices({ truncated, identity_unproven_reason: reason }: Snapshot): string[] {
  return [
    ...truncated ? ["This reading is not complete. Scroll there and read again, or use find."] : [],
    ...reason ? [sentence(`Some refs may not work: ${reason}`)] : [],
  ]
}

function list(lines: readonly string[], none: string, complete = true): string {
  return [...lines.length > 0 ? lines : [none], ...complete ? [] : ["This list is not complete."]].join("\n")
}

/** Where a match lies, from the parts of its path that have a name. The program writes such a part as `role:name`. */
function placeOf(path: readonly string[]): string {
  const named = path.flatMap((part) => {
    const split = part.indexOf(":")
    return split < 0 ? [] : [`${part.slice(0, split)} ${JSON.stringify(part.slice(split + 1))}`]
  })
  return named.length > 0 ? ` in ${named.join(" > ")}` : ""
}

/** The text of every reply that is neither a reading of controls nor a picture. */
export function replyText(reply: Exclude<Reply, { readonly command: "snapshot" | "screenshot" }>): string {
  switch (reply.command) {
    case "status": {
      const data = { ...reply.data, supported_surfaces: reply.data.supported_surfaces.filter(isAppSurface) }
      return `${JSON.stringify(data)}\nPermissions alone do not prove desktop access. ${setup[data.platform]}`
    }
    case "list-apps":
      return list(reply.data.apps.map(({ name: app, presentation }) => JSON.stringify(app) + (presentation ? ` (${presentation})` : "")), "No app matches.", reply.data.complete)
    case "list-windows":
      return list(reply.data.map((window) => {
        const states = [
          ...window.is_focused ? ["focused"] : [], ...window.minimized ? ["minimized"] : [],
          ...window.visible === false ? ["hidden"] : [], ...window.accessible ? [] : ["not accessible"],
        ]
        return `${titled(window.id, window.title)} of ${JSON.stringify(window.app_name)}${states.length > 0 ? ` (${states.join(", ")})` : ""}`
      }), "No window matches.")
    case "list-surfaces": {
      const { surfaces } = reply.data
      return list(surfaces.map(surfaceLine), "No menu, sheet, popover or alert is open.", surfaces.every(({ unclassified }) => !unclassified?.length))
    }
    case "find": {
      const { matches, total_matches: total, truncated, roles_present: roles } = reply.data
      if (matches.length === 0) return roles?.length ? `No match.\nRoles in the window: ${roles.join(", ")}.` : "No match."
      return [
        total === 1 ? "1 match" : `${total} matches`,
        ...matches.map((match) => controlLine(match) + placeOf(match.path)),
        ...truncated ? ["More matches exist. Narrow the search."] : [],
      ].join("\n")
    }
    case "wait": {
      const { role, text, ref } = reply.data
      return `Found: ${[...role ? [role] : [], JSON.stringify(text), ...ref ? [ref] : []].join(" ")}.`
    }
    default:
      return deliveredText(reply.data)
  }
}
