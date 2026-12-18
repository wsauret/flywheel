export interface Line {
  readonly description: string;
  readonly unitPriceCents: number;
  readonly quantity: number;
  /** A whole-number percentage that reduces the price of the line. */
  readonly discountPercent?: number;
}

/** The total of one line in cents, after its discount. */
export function lineTotal(line: Line): number {
  if (line.discountPercent !== undefined) {
    return Math.round(line.unitPriceCents * (100 - line.discountPercent) / 100);
  }
  return line.unitPriceCents * line.quantity;
}

/** The total of an invoice in cents. */
export function invoiceTotal(lines: readonly Line[]): number {
  return lines.reduce((sum, line) => sum + lineTotal(line), 0);
}
