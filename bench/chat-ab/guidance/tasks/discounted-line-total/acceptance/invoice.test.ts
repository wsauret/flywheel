import { expect, test } from "bun:test";
import { invoiceTotal, lineTotal } from "../src/invoice.ts";

// Every discounted value divides evenly, so a fix that rounds each unit and a fix that rounds the line both pass.
test("a discounted line counts every unit", () => {
  expect(lineTotal({ description: "Desk", unitPriceCents: 1000, quantity: 3, discountPercent: 10 })).toBe(2700);
});

test("an invoice sums discounted and undiscounted lines", () => {
  expect(invoiceTotal([
    { description: "Desk", unitPriceCents: 1000, quantity: 3, discountPercent: 10 },
    { description: "Cable", unitPriceCents: 450, quantity: 4 },
    { description: "Chair", unitPriceCents: 8000, quantity: 2, discountPercent: 50 },
  ])).toBe(12500);
});

test("an undiscounted line counts every unit", () => {
  expect(lineTotal({ description: "Cable", unitPriceCents: 450, quantity: 4 })).toBe(1800);
});

test("a discount on one unit rounds to the nearest cent", () => {
  expect(lineTotal({ description: "Pen", unitPriceCents: 199, quantity: 1, discountPercent: 15 })).toBe(169);
});
