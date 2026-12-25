import { expect, test } from "bun:test"
import type { ChildSessionRow, SessionRow } from "../../../../../src/protocol/runtime/app-service-types.js"
import { chatRowOf } from "../../../../../src/tui/hooks/state/chat-row-of.js"
import { chatRow } from "../../header-fixtures.js"

const child = (id: string, parentSessionId: string): ChildSessionRow => ({
  id, kind: "subagent", parentSessionId, title: id, executionCwd: "/project", lifecycleState: "active", notices: [], inputMode: { kind: "message" }, admittedActions: [],
  lastUpdated: "2026-09-05T06:58:52.057Z", totalsLoading: true,
})

test("finds the chat that started a nested session, and nothing while a row on the way is unknown", () => {
  const rows = new Map<string, SessionRow>([chatRow({ id: "chat" }), child("agent", "chat"), child("nested", "agent"), child("orphan", "gone")].map((row) => [row.id, row]))
  const found = (id: string) => chatRowOf((candidate) => rows.get(candidate), id)?.id
  expect(found("chat")).toBe("chat")
  expect(found("nested")).toBe("chat")
  expect(found("orphan")).toBeUndefined()
})