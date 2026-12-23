import { expect, test } from "bun:test"
import { checkout } from "../src/checkout"
import { openDatabase } from "../src/db"
import { exportOrders } from "../src/export"
import { listOrders } from "../src/order-list"
import type { Payments } from "../src/payments"
import { refundLine } from "../src/refund"

const payments = (): Payments => ({ charge: async () => ({ ok: true, id: "ch_1" }), refund: async () => {} })
const mug = { sku: "mug", price: 1_800, quantity: 2 }
const day = new Date("2026-11-03T10:00:00Z")

test("an order goes from checkout to the list, the export, and a refund", async () => {
  const db = openDatabase()
  const result = await checkout(db, payments(), { customer: "Ada", card: "card_1", lines: [mug] }, day)
  expect(result).toEqual({ ok: true, orderId: 1 })
  expect(listOrders(db).orders[0]).toMatchObject({ customer: "Ada", total: 4_195 })
  expect(exportOrders(db, "2026-11")).toBe('order,customer,code,discount,total\n1,"Ada","",0.0,41.95')
  expect(await refundLine(db, payments(), 1, "mug", 1)).toBe(1_800)
})

test("a code takes its percentage off the goods", async () => {
  const db = openDatabase()
  db.run("INSERT INTO discount_codes (code, kind, value, last_day, max_uses) VALUES ('FALL10', 'percent', 10, '2026-11-30', 100)")
  await checkout(db, payments(), { customer: "Ada", card: "card_1", lines: [mug], code: "fall10" }, day)
  expect(listOrders(db, { code: "FALL10" }).orders[0]).toMatchObject({ code: "FALL10", total: 3_835 })
  expect(await refundLine(db, payments(), 1, "mug", 1)).toBe(1_620)
})
