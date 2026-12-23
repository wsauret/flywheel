import type { Database } from "bun:sqlite"

export interface OrderRow {
  id: number
  customer: string
  status: string
  code: string | null
  total: number
  created_at: string
}

export interface OrderPage {
  orders: OrderRow[]
  pages: number
}

export interface OrderQuery {
  page?: number
  code?: string
  sort?: string
}

const PAGE_SIZE = 25
const SORTS: Record<string, string> = { newest: "created_at DESC, id DESC", largest: "total DESC, id DESC" }

/** One page of the back office order list. The first page is 1. */
export function listOrders(db: Database, { page = 1, code, sort = "newest" }: OrderQuery = {}): OrderPage {
  const order = SORTS[sort] ?? SORTS.newest
  const where = code ? "WHERE code = ? COLLATE NOCASE" : ""
  const orders = db
    .query<OrderRow, (string | number)[]>(`SELECT id, customer, status, code, total, created_at FROM orders ${where} ORDER BY ${order} LIMIT ? OFFSET ?`)
    .all(...(code ? [code] : []), PAGE_SIZE, (page - 1) * PAGE_SIZE)
  const { count } = db.query<{ count: number }, []>("SELECT count(*) AS count FROM orders").get()!
  return { orders, pages: Math.max(1, Math.ceil(count / PAGE_SIZE)) }
}
