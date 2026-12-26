/** The steps of a person at the terminal that several scenes share. */
import type { TmuxApp } from "../uat/tmux-driver.js"
import { atPrompt } from "./terminals.js"

export const shows = (client: TmuxApp, text: string, timeoutMs = 30_000) => client.pollPane(text, (pane) => pane.includes(text), timeoutMs)

export async function press(client: TmuxApp, key: string): Promise<void> {
  client.sendKeys(key)
  await Bun.sleep(700)
}

/** Types at the pace of a person, so that a clip shows the words arrive. */
export async function type(client: TmuxApp, text: string): Promise<void> {
  for (const character of text) {
    client.sendLiteral(character)
    await Bun.sleep(character === " " ? 55 : 32)
  }
}

export async function startClient(shell: TmuxApp): Promise<void> {
  await shell.pollPane("the shell", atPrompt, 15_000)
  await type(shell, "flywheel")
  await press(shell, "Enter")
  await shows(shell, "Send a message (")
}

/** Closes the hint and the tip of a first run, which would stand in every picture. */
export async function closeFirstRunTips(client: TmuxApp): Promise<void> {
  // The client shows the hint once it knows the account.
  await shows(client, "Each tab is one session")
  client.clickText("x", true)
  await client.sendText("/font dismiss")
  await client.pollPane("a chat without tips", (pane) => !pane.includes("Tip:") && !pane.includes("Each tab"), 15_000)
}
