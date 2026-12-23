export type Charge = { ok: true; id: string } | { ok: false; reason: string }

export interface Payments {
  /** Charges the card. The amount is in cents. A declined card is not an error. */
  charge(card: string, amount: number): Promise<Charge>
  refund(orderId: number, amount: number): Promise<void>
}
