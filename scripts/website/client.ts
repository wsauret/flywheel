/** The steps of a person at the terminal that several scenes share. */
import { READY_PROMPT, type TmuxApp } from "../uat/tmux-driver.js"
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
  await shows(shell, READY_PROMPT)
}

/** A real account can start with a notification, such as one about its subscriptions, which would cover the start of a
 *  clip. It arrives some seconds after the prompt. A dismissal holds in every client of the project. */
export async function dismissNotifications(client: TmuxApp): Promise<void> {
  await Bun.sleep(5_000)
  await client.sendText("/notifications")
  const listed = (pane: string) => pane.includes("No notifications") || pane.includes("d dismiss")
  await client.pollPane("the notifications", listed, 15_000)
  for (let tries = 0; tries < 10 && !client.capture().includes("No notifications"); tries++) await press(client, "d")
  await client.pollPane("the last notification to go", (pane) => pane.includes("No notifications"), 5_000)
  await press(client, "Escape")
}

/** The prompt takes text before the settings of a new account are loaded, and until then the client refuses the command. */
export async function closeFirstRunTips(client: TmuxApp): Promise<void> {
  for (let tries = 0; tries < 5 && client.capture().includes("Tip:"); tries++) {
    await client.sendText("/font dismiss")
    await Bun.sleep(1_500)
  }
  await client.pollPane("the font tip to close", (pane) => !pane.includes("Tip:"), 1_000)
}
