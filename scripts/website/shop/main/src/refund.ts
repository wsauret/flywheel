import type { Database } from "bun:sqlite"
import type { Payments } from "./payments"

interface RefundLine {
  price: number
  quantity: number
  refunded: number
}

/** Refunds some units of one order line and returns the amount in cents. */
export async function refundLine(db: Database, payments: Payments, orderId: number, sku: string, units: number): Promise<number> {
  const line = db
    .query<RefundLine, [number, string]>("SELECT price, quantity, refunded FROM order_lines WHERE order_id = ? AND sku = ?")
    .get(orderId, sku)
  if (!line) throw new Error(`Order ${orderId} has no line ${sku}`)
  if (!Number.isInteger(units) || units < 1 || units > line.quantity - line.refunded) throw new Error(`Cannot refund ${units} of ${sku}`)

  const amount = line.price * units
  db.transaction(() => {
    db.query("UPDATE order_lines SET refunded = refunded + ? WHERE order_id = ? AND sku = ?").run(units, orderId, sku)
    db.query("UPDATE orders SET refunded = refunded + ? WHERE id = ?").run(amount, orderId)
  })()
  await payments.refund(orderId, amount)
  return amount
}
