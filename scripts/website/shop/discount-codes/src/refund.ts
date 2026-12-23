import type { Database } from "bun:sqlite"
import type { Payments } from "./payments"

interface RefundLine {
  price: number
  quantity: number
  refunded: number
  subtotal: number
  discount: number
}

/** Refunds some units of one order line and returns the amount in cents. */
export async function refundLine(db: Database, payments: Payments, orderId: number, sku: string, units: number): Promise<number> {
  const line = db
    .query<RefundLine, [number, string]>(
      `SELECT l.price, l.quantity, l.refunded, o.subtotal, o.discount
       FROM order_lines l JOIN orders o ON o.id = l.order_id
       WHERE l.order_id = ? AND l.sku = ?`,
    )
    .get(orderId, sku)
  if (!line) throw new Error(`Order ${orderId} has no line ${sku}`)
  if (!Number.isInteger(units) || units < 1 || units > line.quantity - line.refunded) throw new Error(`Cannot refund ${units} of ${sku}`)

  // Each line carries its share of the order's discount.
  const share = Math.round((line.discount * line.price) / line.subtotal)
  const amount = line.price * units - share
  db.transaction(() => {
    db.query("UPDATE order_lines SET refunded = refunded + ? WHERE order_id = ? AND sku = ?").run(units, orderId, sku)
    db.query("UPDATE orders SET refunded = refunded + ? WHERE id = ?").run(amount, orderId)
  })()
  await payments.refund(orderId, amount)
  return amount
}
