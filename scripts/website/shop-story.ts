/** What the invented account of the still screens holds, and what its scripted model answers. */
import type { AccountUsage, Exchange, ScriptedModel } from "./scripted-provider.js"
import type { PastChat, StagedProfile } from "./staged-account.js"

const DAY = 24

export const PROFILES: readonly StagedProfile[] = [
  { id: "Personal", accounts: ["robin@example.com", "family@example.com"] },
  { id: "Work", accounts: ["robin.hale@example.com"] },
]

export const USAGE: readonly AccountUsage[] = [
  { account: "robin@example.com", fiveHours: 100, week: 71 },
  { account: "family@example.com", fiveHours: 18, week: 24 },
  { account: "robin.hale@example.com", fiveHours: 9, week: 31 },
]

export const MODELS: readonly ScriptedModel[] = [
  { id: "gpt-6.3-astra", name: "GPT-6.3 Astra" },
  { id: "gpt-6.2-sol", name: "GPT-6.2 Sol" },
  { id: "gpt-6-luna", name: "GPT-6 Luna" },
]

/** The person's own choices: a fast model explores, and a stronger one reviews. */
export const CONFIG = `theme = "system"

[notifications]
desktop = false

[profiles.Personal.roles.explorer]
model = "gpt-6-luna"
effort = "low"

[profiles.Personal.roles.reviewer]
model = "gpt-6.2-sol"
effort = "xhigh"
`

export const PAST_CHATS: readonly PastChat[] = [
  { name: "Webhook signature errors", profile: "Personal", hoursAgo: 27 * DAY, turns: [
    ["Payment webhooks fail about once an hour. Find out why.", "Every failure is the same error:\n\n```\nWebhookSignatureError: timestamp outside the tolerance zone (312s > 300s)\n```\n\nThe payment provider retries a failed event with its first timestamp, so a retry after five minutes is always refused."],
    ["Can we raise the tolerance to 10 minutes?", "We can, but a longer window also accepts a replayed event. I suggest that the handler stores each event id and ignores repeats, and that the tolerance stays at five minutes."],
    ["Good point. Do that instead.", "Done. `src/webhooks.ts` stores the event id and ignores repeats. The tolerance did not change."],
  ] },
  { name: "Order search index", profile: "Personal", hoursAgo: 19 * DAY, turns: [["Order search takes 4 seconds for large stores.", "The query had no index on `store_id, created_at`. With the index, the slowest store takes 90 ms."]] },
  { name: "Stock sync retries", profile: "Personal", hoursAgo: 13 * DAY, turns: [["The stock sync stops after one failed request.", "It now retries three times and then records the item for the next run."]] },
  { name: "Payment SDK upgrade", profile: "Personal", hoursAgo: 8 * DAY, turns: [["Upgrade the payment SDK to the next major version.", "The upgrade is done. One webhook field changed its name, and the signature check still passes."]] },
  { name: "Refund rounding", profile: "Personal", hoursAgo: 5 * DAY, turns: [["Partial refunds are sometimes one cent off.", "The code rounded each line. It now rounds the total once, and the last line takes the difference."]] },
  { name: "Shipping label PDF", profile: "Personal", hoursAgo: DAY + 3, turns: [["Print two shipping labels on one page.", "Two labels now fit on one A4 page. I compared the PDF with the old layout."]] },
]

export const RECALL_QUESTION = "What was the exact error we hit last month, and why did we change the plan?"
export const EXPORT_REQUEST = "Let finance export only the paid orders."
export const SECRET_REQUEST = "Rotate the webhook secret."
export const TESTS_REQUEST = "Speed up the checkout tests."

const PAID_ORDERS_PATCH = `*** Begin Patch
*** Update File: src/export.ts
@@
-export function exportOrders(db: Database, month: string): string {
+export function exportOrders(db: Database, month: string, status?: string): string {
   const rows = db
-    .query<ExportRow, [string]>("SELECT id, customer, total FROM orders WHERE created_at LIKE ? || '-%' ORDER BY id")
-    .all(month)
+    .query<ExportRow, [string, string | null]>("SELECT id, customer, total FROM orders WHERE created_at LIKE ? || '-%' AND status = coalesce(?, status) ORDER BY id")
+    .all(month, status ?? null)
*** End Patch`

export const SCRIPT: readonly Exchange[] = [
  { message: RECALL_QUESTION, title: "Webhook error recap", turns: [
    { say: "I will look for it in the earlier sessions of this project.", call: { name: "recall", input: { action: "search", scope: "project", query: "webhook tolerance" } } },
    { say: "The error was:\n\n```\nWebhookSignatureError: timestamp outside the tolerance zone (312s > 300s)\n```\n\nThe payment provider retries an event with its first timestamp. You first planned to raise the tolerance to 10 minutes. You changed the plan because a longer window also accepts replayed events, so the handler now stores each event id and ignores repeats." },
  ] },
  { message: EXPORT_REQUEST, title: "Export of paid orders", short: "Paid orders", turns: [
    { say: "I will read the export first.", call: { name: "read", input: { path: "src/export.ts" } } },
    { call: { name: "apply_patch", input: PAID_ORDERS_PATCH } },
    { call: { name: "bash", input: { summary: "Run the tests", command: "bun test" } } },
    { say: "`exportOrders` now takes a status, so finance can export only the paid orders. Without a status, the export is the same as before, and the tests pass." },
  ] },
  { message: SECRET_REQUEST, title: "Webhook secret rotation", turns: [
    { say: "Two services still sign with the old secret.", call: { name: "ask_user", input: {
      context: "Two services still sign with the old webhook secret. If I remove it now, their events fail until they deploy.",
      question: "Keep the old secret valid for a while?", header: "Old secret",
      options: [{ label: "Keep it for 24 hours", description: "Both secrets work until tomorrow." }, { label: "Remove it now", description: "Events from the two services fail until they deploy." }],
    } } },
  ] },
  { message: TESTS_REQUEST, title: "Faster checkout tests", turns: [{ say: "I will time each test file first.", working: true }] },
]
