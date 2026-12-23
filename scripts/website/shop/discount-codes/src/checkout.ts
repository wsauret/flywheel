import type { Database } from "bun:sqlite"
import { findCode, redeemCode } from "./discounts"
import type { Payments } from "./payments"
import { totals, type Line } from "./totals"

export interface Cart {
  customer: string
  card: string
  lines: Line[]
  code?: string
}

export type Checkout = { ok: true; orderId: number } | { ok: false; reason: string }

export async function checkout(db: Database, payments: Payments, cart: Cart, now = new Date()): Promise<Checkout> {
  if (cart.lines.length === 0) return { ok: false, reason: "The cart is empty." }
  const code = cart.code ? findCode(db, cart.code, now) : undefined
  if (cart.code && !code) return { ok: false, reason: "This code is not valid." }
  const { subtotal, discount, shipping, total } = totals(cart.lines, code)

  if (code && !redeemCode(db, code.code)) return { ok: false, reason: "This code has been used up." }
  const charge = await payments.charge(cart.card, total)
  if (!charge.ok) return { ok: false, reason: charge.reason }

  const save = db.transaction(() => {
    const order = db
      .query<{ id: number }, [string, number, number, number, number, string | null, string]>(
        "INSERT INTO orders (customer, status, subtotal, discount, shipping, total, code, created_at) VALUES (?, 'paid', ?, ?, ?, ?, ?, ?) RETURNING id",
      )
      .get(cart.customer, subtotal, discount, shipping, total, code?.code ?? null, now.toISOString())!
    const insert = db.query("INSERT INTO order_lines (order_id, sku, price, quantity) VALUES (?, ?, ?, ?)")
    for (const line of cart.lines) insert.run(order.id, line.sku, line.price, line.quantity)
    return order.id
  })
  return { ok: true, orderId: save() }
}
