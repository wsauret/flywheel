const replacements = new Map([
  ["utilize", "use"],
  ["commence", "start"],
  ["assistance", "help"],
]);

export function simplify(copy: string, terms: readonly string[] = []): string {
  return copy.replace(/\b\w+\b/g, word => replacements.get(word) ?? word);
}
