/** `text` with at most `limit` characters, counted in code points so a cut
 *  never splits one. A longer text ends in an ellipsis inside the limit. */
export function boundedText(text: string, limit: number): string {
  // A string never holds more code points than UTF-16 units.
  if (text.length <= limit) return text
  const characters = Array.from(text)
  return characters.length <= limit ? text : `${characters.slice(0, limit - 1).join("")}…`
}
