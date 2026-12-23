import type { Database } from "bun:sqlite"

export interface OrderRow {
  id: number
  customer: string
  status: string
  total: number
  created_at: string
}

export interface OrderPage {
  orders: OrderRow[]
  pages: number
}

const PAGE_SIZE = 25

/** One page of the back office order list. The first page is 1. */
export function listOrders(db: Database, page = 1): OrderPage {
  const orders = db
    .query<OrderRow, [number, number]>("SELECT id, customer, status, total, created_at FROM orders ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?")
    .all(PAGE_SIZE, (page - 1) * PAGE_SIZE)
  const { count } = db.query<{ count: number }, []>("SELECT count(*) AS count FROM orders").get()!
  return { orders, pages: Math.max(1, Math.ceil(count / PAGE_SIZE)) }
}
