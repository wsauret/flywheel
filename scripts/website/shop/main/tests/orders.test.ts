import { expect, test } from "bun:test"
import { checkout } from "../src/checkout"
import { openDatabase } from "../src/db"
import { exportOrders } from "../src/export"
import { listOrders } from "../src/order-list"
import type { Payments } from "../src/payments"
import { refundLine } from "../src/refund"

const payments = (): Payments => ({ charge: async () => ({ ok: true, id: "ch_1" }), refund: async () => {} })
const mug = { sku: "mug", price: 1_800, quantity: 2 }

test("an order goes from checkout to the list, the export, and a refund", async () => {
  const db = openDatabase()
  const result = await checkout(db, payments(), { customer: "Ada", card: "card_1", lines: [mug] }, new Date("2026-11-03T10:00:00Z"))
  expect(result).toEqual({ ok: true, orderId: 1 })
  expect(listOrders(db).orders[0]).toMatchObject({ customer: "Ada", total: 4_195 })
  expect(exportOrders(db, "2026-11")).toBe('order,customer,total\n1,"Ada",41.95')
  expect(await refundLine(db, payments(), 1, "mug", 1)).toBe(1_800)
})
