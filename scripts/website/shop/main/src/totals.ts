export interface Line {
  sku: string
  price: number
  quantity: number
}

export interface Totals {
  subtotal: number
  shipping: number
  total: number
}

const FREE_SHIPPING_FROM = 5_000
const SHIPPING = 595

export function totals(lines: Line[]): Totals {
  const subtotal = lines.reduce((sum, line) => sum + line.price * line.quantity, 0)
  const shipping = subtotal >= FREE_SHIPPING_FROM ? 0 : SHIPPING
  return { subtotal, shipping, total: subtotal + shipping }
}
