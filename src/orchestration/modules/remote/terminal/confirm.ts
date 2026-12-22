/** Asks a yes or no question at the person's terminal, with the same keys
 *  each time: Enter, `y` and `yes` answer true, `n` and `no` answer false,
 *  and any other answer asks again. Rejects as `prompt` does. */
export async function confirm(prompt: (question: string) => Promise<string>, question: string): Promise<boolean> {
  for (;;) {
    const answer = (await prompt(`${question} (Enter: yes, n: no) `)).toLowerCase()
    if (answer === "" || answer === "y" || answer === "yes") return true
    if (answer === "n" || answer === "no") return false
  }
}
