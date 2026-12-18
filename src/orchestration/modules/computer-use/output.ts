import { Option, Schema } from "effect"
import { exactStruct } from "../../../infra/guards/exact-struct.js"
import type { OwnedCommandResult } from "../../../infra/owned-command.js"
import { readFileUnder } from "../../../infra/platform/files/write-file-under.js"
import { redactDeep } from "../../../infra/redact-secrets.js"
import { resizeImageWithin } from "../../agent-runtime/tools/read/image-resize.js"
import { MAX_FINALIZED_IMAGE_BYTES } from "../../agent-runtime/tools/results/truncation.js"
import type { ToolResult } from "../../agent-runtime/tools/types.js"
import { isAppSurface, qualifiedRef, screenshotFile } from "./actions.js"

const name = Schema.NonEmptyString
const strings = Schema.Array(Schema.String)
const optionalName = Schema.optionalKey(name)
const optionalText = Schema.optionalKey(Schema.String)
const optionalFlag = Schema.optionalKey(Schema.Boolean)
const optionalCount = Schema.optionalKey(Schema.Natural)
const optionalBounds = Schema.optionalKey(Schema.Struct({ x: Schema.Finite, y: Schema.Finite, width: Schema.Finite, height: Schema.Finite }))
const windowIdentity = Schema.Struct({ id: name, title: Schema.String })
const windowInfo = Schema.Struct({
  ...windowIdentity.fields,
  app_name: Schema.String, pid: Schema.Natural, bounds: optionalBounds, is_focused: Schema.Boolean, accessible: Schema.Boolean,
  minimized: optionalFlag, visible: optionalFlag,
})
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
  value: Schema.optionalKey(Schema.NullOr(Schema.String)), states: Schema.optionalKey(strings), bounds: optionalBounds,
}
const nodeFields = Schema.Struct({
  ...control,
  available_actions: Schema.optionalKey(strings), description: optionalText, hint: optionalText,
  placeholder: optionalText, subrole: optionalText, role_description: optionalText,
  native_id: Schema.optionalKey(Schema.Struct({ kind: name, value: Schema.String })),
  children_count: optionalCount, subtree_truncated: optionalFlag, row_count: optionalCount, column_count: optionalCount,
})
type Node = typeof nodeFields.Type & { readonly children?: readonly Node[] }
const node: Schema.Codec<Node> = Schema.Struct({
  ...nodeFields.fields,
  children: Schema.optionalKey(Schema.Array(Schema.suspend(() => node))),
})
const snapshot = Schema.Struct({
  app: Schema.String, window: Schema.optionalKey(windowIdentity), snapshot_id: snapshotId, ref_count: Schema.Natural, complete: Schema.Boolean,
  identity_unproven: optionalFlag, identity_unproven_reason: optionalText,
  truncated: optionalFlag, nodes_observed: optionalCount, tree: node,
})
const find = Schema.Struct({
  snapshot_id: Schema.optionalKey(snapshotId), total_matches: Schema.Natural, truncated: Schema.Boolean, roles_present: Schema.optionalKey(strings),
  matches: Schema.Array(Schema.Struct({ ...control, interactive: Schema.Boolean, path: strings })),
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
  action: name, disposition, surfaces: Schema.optionalKey(Schema.Array(surface)),
  effect: Schema.optionalKey(Schema.Literals(["observed", "not_observed", "indeterminate"])),
  details: Schema.optionalKey(Schema.Struct({
    verification_scope: optionalName, application_commit: optionalName, foreground: optionalName, surfaces: optionalName,
  })),
  post_state: Schema.optionalKey(Schema.Struct({
    role: name, states: Schema.optionalKey(strings), enabled: optionalFlag, hidden: optionalFlag, offscreen: optionalFlag,
  })),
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
const decodeResponse = Schema.decodeUnknownOption(Schema.Union([
  exactStruct(Schema.Struct({ version, ok: Schema.Literal(false), command: name, error: failure })),
  success(Schema.Literal("status"), status),
  success(Schema.Literal("list-apps"), Schema.Struct({
    complete: optionalFlag, apps: Schema.Array(Schema.Struct({ name: Schema.String, pid: Schema.Natural, bundle_id: optionalText, presentation: optionalName })),
  })),
  success(Schema.Literal("list-windows"), Schema.Array(windowInfo)),
  success(Schema.Literal("list-surfaces"), Schema.Struct({ pid: Schema.Natural, surfaces: Schema.Array(surface) })),
  success(Schema.Literal("snapshot"), snapshot),
  success(Schema.Literal("find"), find),
  success(Schema.Literal("wait"), Schema.Struct({
    snapshot_id: snapshotId, found: Schema.Literal(true), elapsed_ms: Schema.Natural, text: Schema.String, role: Schema.NullOr(name), ref: Schema.NullOr(qualifiedRef),
  })),
  success(Schema.Literal("screenshot"), screenshot),
  success(Schema.Literal("focus-window"), Schema.Struct({ disposition, focused: windowInfo })),
  success(Schema.Literals(["click", "mouse-click", "focus", "check", "uncheck", "type", "set-value", "select", "scroll", "press"]), action),
]))

const setup = {
  macos: "Use an unlocked graphical login. In System Settings > Privacy & Security, check Accessibility and, for screenshots, Screen Recording for the requesting process.",
  windows: "Run Flywheel in the same signed-in, unlocked desktop session as the app. An elevated app may block control from a lower privilege level.",
  linux: "Check that the Flywheel service has the graphical login's DISPLAY or WAYLAND_DISPLAY, XAUTHORITY for X11, and session bus for AT-SPI. If missing, restore the login environment and restart the service. Wayland can restrict capture and input.",
}
const inspect = "Inspect the app before deciding whether to repeat the action."

/** A missing or contradictory reply cannot establish whether an action reached the app. */
export function unknownOutcome(reason: string): ToolResult {
  return { outcome: "error", content: `${reason} Delivery is unknown. ${inspect}` }
}

function failed(command: string, error: typeof failure.Type): ToolResult {
  const { code, message, disposition: { delivery, retry }, details } = error
  if (command === "press" && code === "POLICY_DENIED" && message.endsWith("; pass --force to override")) {
    return { outcome: "error", content: `${code}: This shortcut is blocked (${delivery}, retry: ${retry}). Leave it to the person.` }
  }
  let remedy: string
  if (details?.display_unavailable || details?.kind === "native_window_unproven") remedy = setup.linux
  else if (code === "STALE_REF" || code === "SNAPSHOT_NOT_FOUND" || code === "AMBIGUOUS_TARGET") remedy = "Take a new snapshot in this agent and identify the exact target."
  else if (code === "POLICY_DENIED") remedy = "Do not switch to foreground unless the person explicitly requested it."
  else if (code === "TREE_TOO_LARGE") remedy = "Use find or an interactive snapshot to narrow the result."
  else if (code === "PERM_DENIED" || code.endsWith("_NOT_SUPPORTED")) {
    remedy = setup[process.platform === "darwin" ? "macos" : process.platform === "win32" ? "windows" : "linux"]
  }
  else remedy = "Check the current window and controls."
  return { outcome: "error", content: `${code}: ${message} (${delivery}, retry: ${retry}). ${remedy} ${inspect}` }
}

async function imageResult(home: string, capture: typeof screenshot.Type, window: string | undefined): Promise<ToolResult> {
  // The CLI caps PNGs at 64 MiB. Read its fixed file before cleanup instead of piping a larger base64 envelope.
  const bytes = readFileUnder(home, capture.path, { maxBytes: 64 * 1024 * 1024 })
  const image = bytes?.toString("latin1", 0, 8) === "\x89PNG\r\n\x1a\n" ? await resizeImageWithin(bytes, MAX_FINALIZED_IMAGE_BYTES) : undefined
  if (image?.kind !== "decoded" || image.originalWidth !== capture.width || image.originalHeight !== capture.height) {
    return { outcome: "error", content: "Cannot decode or confirm the window image. Inspect controls with a snapshot instead." }
  }
  const text = `Window capture ${capture.width}x${capture.height} pixels, display scale ${capture.scale_factor}. Returned image ${image.width}x${image.height} pixels. For clickPoint, measure the visible window in the returned image, excluding shadows. On each axis, subtract the window's top-left offset in pixels, then multiply by its native size from windows divided by its visible size in pixels. If the edges are unclear, use a ref instead.`
  const source = window === undefined ? {} : { source: `window ${window}` }
  return { outcome: "ok", content: [{ type: "image", mediaType: image.mimeType, data: image.data, ...source }, { type: "text", text }] }
}

/** One line per control keeps large snapshots searchable through the normal tool-output boundary. */
function snapshotText({ tree, ...summary }: typeof snapshot.Type): string {
  const lines = [JSON.stringify(summary), "Bounds are screen coordinates. For a local point, subtract the origin reported by windows."]
  function visit({ children, ...item }: Node, depth: number): void {
    lines.push("  ".repeat(depth) + JSON.stringify(item))
    for (const child of children ?? []) visit(child, depth + 1)
  }
  visit(tree, 0)
  return lines.join("\n")
}

/** Decode one CLI reply. Never quote stderr, a failed parse, or an image payload in text. `window` is the window that
 *  the command targets, which a screenshot names as the source of its image. */
export async function desktopOutput(command: string, result: OwnedCommandResult, home: string, window: string | undefined, remember: (id: string) => void): Promise<ToolResult> {
  if (result.timedOut) return unknownOutcome("Computer use timed out.")
  if (result.stdoutTruncated) return unknownOutcome("The desktop response was too large. Narrow the observation.")
  let raw: unknown
  try {
    raw = JSON.parse(result.stdout)
  } catch {
    return unknownOutcome("No readable desktop response.")
  }
  const decoded = decodeResponse(raw)
  if (Option.isNone(decoded) || decoded.value.command !== command || decoded.value.ok !== (result.exitCode === 0)) {
    return unknownOutcome("Invalid or inconsistent desktop response.")
  }
  const response = decoded.value
  if (!response.ok) return failed(command, redactDeep(response.error))
  if ("snapshot_id" in response.data && response.data.snapshot_id) remember(response.data.snapshot_id)
  // Escaped whitespace can hide credential boundaries. Mask decoded text before JSON serialization.
  const reply = redactDeep(response)
  switch (reply.command) {
    case "status": {
      const data = { ...reply.data, supported_surfaces: reply.data.supported_surfaces.filter(isAppSurface) }
      return { outcome: "ok", content: `${JSON.stringify(data)}\nPermissions alone do not prove desktop access. ${setup[data.platform]}` }
    }
    case "screenshot": return imageResult(home, reply.data, window)
    case "snapshot": return { outcome: "ok", content: snapshotText(reply.data) }
    default: {
      const text = JSON.stringify(reply.data)
      return { outcome: "ok", content: "disposition" in reply.data ? `${text}\n${inspect}` : text }
    }
  }
}
