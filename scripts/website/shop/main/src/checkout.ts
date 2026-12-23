import type { Database } from "bun:sqlite"
import type { Payments } from "./payments"
import { totals, type Line } from "./totals"

export interface Cart {
  customer: string
  card: string
  lines: Line[]
}

export type Checkout = { ok: true; orderId: number } | { ok: false; reason: string }

export async function checkout(db: Database, payments: Payments, cart: Cart, now = new Date()): Promise<Checkout> {
  if (cart.lines.length === 0) return { ok: false, reason: "The cart is empty." }
  const { subtotal, shipping, total } = totals(cart.lines)

  const charge = await payments.charge(cart.card, total)
  if (!charge.ok) return { ok: false, reason: charge.reason }

  const save = db.transaction(() => {
    const order = db
      .query<{ id: number }, [string, number, number, number, string]>(
        "INSERT INTO orders (customer, status, subtotal, shipping, total, created_at) VALUES (?, 'paid', ?, ?, ?, ?) RETURNING id",
      )
      .get(cart.customer, subtotal, shipping, total, now.toISOString())!
    const insert = db.query("INSERT INTO order_lines (order_id, sku, price, quantity) VALUES (?, ?, ?, ?)")
    for (const line of cart.lines) insert.run(order.id, line.sku, line.price, line.quantity)
    return order.id
  })
  return { ok: true, orderId: save() }
}
