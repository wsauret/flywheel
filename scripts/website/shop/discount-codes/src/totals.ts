import type { DiscountCode } from "./discounts"

export interface Line {
  sku: string
  price: number
  quantity: number
}

export interface Totals {
  subtotal: number
  discount: number
  shipping: number
  total: number
}

const FREE_SHIPPING_FROM = 5_000
const SHIPPING = 595

export function totals(lines: Line[], code?: DiscountCode): Totals {
  const subtotal = lines.reduce((sum, line) => sum + line.price * line.quantity, 0)
  const discount = code ? discountOn(subtotal, code) : 0
  const shipping = subtotal >= FREE_SHIPPING_FROM ? 0 : SHIPPING
  return { subtotal, discount, shipping, total: subtotal - discount + shipping }
}

function discountOn(subtotal: number, code: DiscountCode): number {
  if (code.kind === "percent") return (subtotal * code.value) / 100
  return Math.min(code.value, subtotal)
}
