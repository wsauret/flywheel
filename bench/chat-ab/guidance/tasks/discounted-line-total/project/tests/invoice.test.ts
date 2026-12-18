import { expect, test } from "bun:test";
import { invoiceTotal, lineTotal } from "../src/invoice.ts";

test("a line without a discount counts every unit", () => {
  expect(lineTotal({ description: "Cable", unitPriceCents: 450, quantity: 4 })).toBe(1800);
});

test("a discount applies to a single unit", () => {
  expect(lineTotal({ description: "Lamp", unitPriceCents: 2000, quantity: 1, discountPercent: 25 })).toBe(1500);
});

test("an invoice sums its lines", () => {
  expect(invoiceTotal([
    { description: "Cable", unitPriceCents: 450, quantity: 4 },
    { description: "Plug", unitPriceCents: 199, quantity: 1 },
  ])).toBe(1999);
});
