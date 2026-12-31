/** Whether this keyboard has a Command key, which `Mod` stands for there. `Mod` is Ctrl on any other. */
export function appleKeyboard(platform: string): boolean {
  return /mac|iphone|ipad/i.test(platform)
}

/** The command key's name on this keyboard. */
export function modKeyLabel(platform: string): string {
  return appleKeyboard(platform) ? "⌘" : "Ctrl"
}
