/** The command key's name on this keyboard. */
export function modKeyLabel(platform: string): string {
  return /mac|iphone|ipad/i.test(platform) ? "⌘" : "Ctrl"
}
