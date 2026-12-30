/**
 * Display formatting for client transcript surfaces. Lives in the shared
 * client core so every client renders the same figures and activity words.
 */

import type { RuntimeSessionDetailView } from "../session/session-detail-protocol-types.js"
import type { BudgetSummary } from "./host/host-contract.js"
import type { BudgetView } from "../session/budget-protocol-types.js"
import type { FrontendActivity } from "../runtime/app-service-types.js"
import type { RuntimeAuthProfileWriteScope } from "../auth/auth-profile-selection-protocol-types.js"
import type { RuntimeAuthProfileView } from "../auth/auth-status-protocol-types.js"
import type { ModelAssignmentRow, ModelOptionRow } from "../auth/model-assignment-protocol-types.js"
import type { SettingScope } from "../settings/setting-catalog.js"
import { firstReadWords } from "../runtime/reading.js"

const CHAT_SCOPE_LABELS = {
  session: "This session",
  defaults: "New sessions",
  "defaults-and-session": "Both",
} as const

/** Profile and model write targets, starting with the open chat or otherwise the defaults.
 *  Workflow and inherited role restrictions belong to the model picker. */
export function chatScopeChoices(sessionId: string | undefined) {
  const scopes: RuntimeAuthProfileWriteScope[] = sessionId === undefined
    ? [{ kind: "defaults" }]
    : [{ kind: "session", sessionId }, { kind: "defaults" }, { kind: "defaults-and-session", sessionId }]
  return scopes.map((scope) => ({ scope, label: CHAT_SCOPE_LABELS[scope.kind] }))
}

/** A role compares its own model and effort with inheritance. A workflow record instead reports who chose it for this run. */
export function modelAssignmentMark(row: ModelAssignmentRow, workflow = false): string | undefined {
  const changed = workflow ? row.modelSource === "explicit" : !row.matchesInheritedPair
  return changed ? "set by you" : undefined
}

/** The profile beside the Models title, only when there is a choice of profiles. */
export function modelProfileMark(profile: RuntimeAuthProfileView | undefined): string | undefined {
  if (!profile || profile.availableProfiles.length < 2) return undefined
  return profile.source === "environment" || profile.source === "project"
    ? `${profile.displayName} (${profile.source})`
    : profile.displayName
}

/** A picker names the profile only for a write that changes its defaults. */
export function modelScopeNote(scope: RuntimeAuthProfileWriteScope["kind"] | "profile", profile: RuntimeAuthProfileView | undefined): string {
  if (scope === "session") return "Applies to this session"
  const name = profile && profile.availableProfiles.length > 1 ? profile.displayName : undefined
  if (scope === "profile") return name ? `Applies to the ${name} profile` : "Applies to this profile"
  const target = scope === "defaults" ? "new sessions" : "this session and new sessions"
  return `Applies to ${target}${name ? ` in the ${name} profile` : ""}`
}

/** Why one model write cannot reach a chat and new sessions that run on two profiles. */
export const PROFILES_DIFFER = "This session and new sessions use different profiles. Change them separately."

/** A compound model write uses the chat profile, not a second profile's defaults. */
export function modelScopeRestriction(workflowAgent: boolean, chatId: string | undefined, defaultId: string | undefined) {
  if (workflowAgent) return "Workflow agents cannot update both scopes."
  if (!chatId || !defaultId) return firstReadWords("Reading profiles")
  if (chatId !== defaultId) return PROFILES_DIFFER
  return undefined
}

/** The name of the project at `root`, as every client shows it: the last segment of
 *  the path in either separator, or the root itself when it has none. */
export function projectNameOf(root: string): string {
  return root.split(/[\\/]/).filter(Boolean).at(-1) ?? root
}

/** One project of a list: the name that its row shows, and its root. */
interface NamedProject {
  readonly label: string
  readonly root: string
}

/** The end of a project's path that tells it apart from every other listed
 *  project of the same name, or nothing when no other has its name. It takes
 *  the fewest folders that do so, at least two, and starts with an ellipsis
 *  when folders above them are left out. */
export function distinguishingPath(project: NamedProject, projects: readonly NamedProject[]): string | undefined {
  const peers = projects.filter((candidate) => candidate.label === project.label && candidate.root !== project.root)
  if (peers.length === 0) return undefined
  const segments = project.root.split(/[\\/]/).filter(Boolean)
  for (let count = 2; count <= segments.length; count += 1) {
    const suffix = segments.slice(-count).join("/")
    if (peers.every((candidate) => !candidate.root.replaceAll("\\", "/").endsWith(suffix))) {
      return `${count < segments.length ? "…/" : project.root.startsWith("/") ? "/" : ""}${suffix}`
    }
  }
  return project.root
}

/** What a setting's scope mark names (PI-INTERACTION-199). Each is undefined until the client knows it. */
interface SettingScopeNames {
  readonly profile: string | undefined
  readonly project: string | undefined
}

/** The displayed and searchable mark of a setting. Pass the selected write target
 *  for a chat row. Without an open chat, only the defaults can change. */
export function settingScopeMark(scope: SettingScope, names: SettingScopeNames, target: RuntimeAuthProfileWriteScope["kind"] = "defaults"): string | undefined {
  switch (scope) {
    case "account": return undefined
    case "chat": return CHAT_SCOPE_LABELS[target]
    case "project": return names.project
    case "profile": return names.profile
  }
}

/** Reads the automatic deletion threshold: zero disables deletion. */
export function formatAutoDeleteSessionDays(days: number): string {
  return days === 0 ? "Off" : `${days} ${days === 1 ? "day" : "days"}`
}

/** Reads the deletion field's displayed value or a whole number of days.
 * Zero and Off disable deletion; invalid drafts carry the field's error. */
export function parseAutoDeleteSessionDays(text: string): { readonly value: number } | { readonly problem: string } {
  const draft = text.trim()
  if (draft.toLowerCase() === "off") return { value: 0 }
  if (/^\d+(?:\s+days?)?$/i.test(draft)) {
    const days = Number(draft.replace(/\s+days?$/i, ""))
    if (Number.isSafeInteger(days)) return { value: days }
  }
  return { problem: "Enter a whole number of days, or Off." }
}

/** Names live work. An in-flight card can arrive before its status or outlast
 *  its runner, so a missing, absent, or idle status makes no phase claim. */
export function formatActivity(activity: FrontendActivity | undefined): string {
  switch (activity) {
    case "waiting": return "Waiting"
    case "thinking": return "Thinking"
    case "generating": return "Generating"
    case "executing_tools": return "Executing"
    case "awaiting_user": return "Waiting for you"
    case "absent":
    case "idle":
    case undefined: return "Working"
  }
}

export function formatTokens(n: number, options: { preserveDecimal?: boolean } = {}): string {
  if (n < 1000) return n.toString()
  if (n < 1_000_000) return `${formatFixed(n / 1000, options.preserveDecimal)}k`
  return `${formatFixed(n / 1_000_000, options.preserveDecimal)}M`
}

/** What the current response streamed so far, as a live activity line shows it: an estimate from its characters, and
 *  nothing before the first. ↑ says that the session waits on the model, ↓ that output arrived. */
export function formatStreamedTokens(chars: number, waiting: boolean): string | undefined {
  const tokens = Math.round(chars / 4)
  return tokens > 0 ? `${waiting ? "↑" : "↓"} ${formatTokens(tokens, { preserveDecimal: true })} tokens` : undefined
}

function formatFixed(n: number, preserveDecimal = false): string {
  const fixed = n.toFixed(1)
  return preserveDecimal ? fixed : fixed.replace(/\.0$/, "")
}

export function formatElapsed(ms: number): string {
  const totalSec = Math.floor(ms / 1000)
  if (totalSec < 60) return `${totalSec}s`
  return formatWholeSeconds(totalSec)
}

/** A running clock whose text keeps its width while seconds pass, such as
 *  `3m 09s`, for a place where a wider text would move its neighbors. */
export function formatClock(ms: number): string {
  const seconds = Math.floor(ms / 1000)
  const minutes = Math.floor(seconds / 60)
  const hours = Math.floor(minutes / 60)
  const padded = (value: number) => String(value).padStart(2, "0")
  const tail = `${padded(seconds % 60)}s`
  if (minutes === 0) return tail
  return hours === 0 ? `${minutes}m ${tail}` : `${hours}h ${padded(minutes % 60)}m ${tail}`
}

/** A duration at the precision its unit shows. Each step rounds before it
 *  picks the unit and splits hours, minutes, and seconds, so a rounded figure
 *  carries into the next unit instead of reading `60.0s` or `1m 60s`. */
export function formatDuration(ms: number): string {
  const whole = Math.round(ms)
  if (whole < 1000) return `${whole}ms`
  const tenths = Math.round(whole / 100)
  if (tenths < 600) return `${(tenths / 10).toFixed(1)}s`
  const seconds = Math.round(whole / 1000)
  return formatWholeSeconds(seconds)
}

function formatWholeSeconds(seconds: number): string {
  const minutes = Math.floor(seconds / 60)
  const remainder = seconds % 60
  if (minutes < 60) return `${minutes}m ${remainder}s`
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m ${remainder}s`
}

/** Formats a USD amount to the nearest cent. An amount that rounds to no cent
 *  is empty, so no compact reading shows a cost of zero. */
export function formatCost(usd: number): string {
  const cents = usd.toFixed(2)
  return Number(cents) > 0 ? `$${cents}` : ""
}

/** A price per million tokens, which can be a fraction of a cent. */
export function formatTokenPrice(usd: number): string {
  return Number.isInteger(usd) ? `$${usd}` : `$${usd.toFixed(usd < 0.01 ? 4 : 2)}`
}

export const FAST_UNAVAILABLE = "Not available for this model"

/** What Fast does for a model that offers it: the provider's own words, or the fast price against the standard price
 *  when the provider gives none (PI-MODEL-106). */
export function fastOfferText({ fast, cost }: { readonly fast: NonNullable<ModelOptionRow["fast"]>; readonly cost?: ModelOptionRow["cost"] }): string {
  if (fast.description !== undefined) return fast.description
  if (fast.cost === undefined) return "faster replies at a price that no catalog states"
  const standard = cost === undefined ? "" : `, instead of ${formatTokenPrice(cost.input)} and ${formatTokenPrice(cost.output)}`
  return `faster replies at ${formatTokenPrice(fast.cost.input)} in and ${formatTokenPrice(fast.cost.output)} out per million tokens${standard}`
}

/** Cost figure split by billing: real API-key spend first in plain form,
 *  subscription-covered value as a "~$" estimate, each shown only when it
 *  comes to a cent. The two parts are disjoint; they sum to the total. */
export function formatCostSplit(totalUsd: number, billedUsd: number): string {
  const billed = formatCost(billedUsd)
  const included = formatCost(totalUsd - billedUsd)
  if (billed && included) return `${billed} · ~${included}`
  if (included) return `~${included}`
  return billed
}

/** Status shows the known token count and only the costs that reach a cent. */
export function formatSpend(budget: BudgetView | BudgetSummary): string {
  if (budget.totalsLoading) return "totals loading"
  const tokens = "tokens" in budget ? budget.tokens : budget.totalTokens
  return [`${formatTokens(tokens)} tokens`, formatCostSplit(budget.cost, budget.billedCost), budget.priceUnavailable && "price unavailable"].filter(Boolean).join(" · ")
}

/** The detail source describes one read. Current activity can supersede it without a new detail read. */
export function sessionStatusMark(source: RuntimeSessionDetailView["source"] | undefined, working: boolean | undefined, activity?: FrontendActivity): string | undefined {
  if (working) return "Working"
  return source === "durable" && (activity === undefined || activity === "absent") ? "Loaded from history" : undefined
}

const SHORT_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]

/** A session's last activity in epoch milliseconds, shown relative to the
 *  reader's clock. After a week the local date fits in six columns. */
export function formatTimeAgo(then: number, now = Date.now()): string {
  if (Number.isNaN(then)) return ""
  const seconds = Math.max(0, Math.round((now - then) / 1000))
  if (seconds < 60) return "now"
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return `${minutes}m`
  const hours = Math.round(minutes / 60)
  if (hours < 24) return `${hours}h`
  const days = Math.round(hours / 24)
  if (days < 7) return `${days}d`
  const date = new Date(then)
  return `${SHORT_MONTHS[date.getMonth()]} ${date.getDate()}`
}

/** A moment as a date and a 24-hour clock time in the reader's zone, such as
 *  `Sep 6, 17:21`, with the year only when it is not this year. Seconds are
 *  noise on anything a person reads back later, and a 12-hour clock needs a
 *  suffix the terminal's narrow rows cannot spare. */
export function formatDateTime(ms: number, now = Date.now()): string {
  const date = new Date(ms)
  const year = date.getFullYear() === new Date(now).getFullYear() ? "" : `, ${date.getFullYear()}`
  return `${SHORT_MONTHS[date.getMonth()]} ${date.getDate()}${year}, ${clockTime(date)}`
}

/** A moment close to now, such as `17:21`, with its date, as
 *  {@link formatDateTime} writes it, only for another day. */
export function formatMoment(ms: number, now = Date.now()): string {
  const date = new Date(ms)
  return date.toDateString() === new Date(now).toDateString() ? clockTime(date) : formatDateTime(ms, now)
}

function clockTime(date: Date): string {
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`
}
