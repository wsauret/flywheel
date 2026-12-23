import { homedir, hostname, userInfo } from "node:os"

interface Machine {
  readonly user: string
  readonly home: string
  readonly host: string
}

const thisMachine = (): Machine => ({ user: userInfo().username, home: homedir(), host: hostname() })

/** What a screen shows that the public page must not: a name or a path of this machine, an address of a real account,
 *  or a pairing link. A terminal breaks a long text across its rows, so each search also reads on in the next row. */
export function privateTexts(screen: string, machine: Machine = thisMachine()): string[] {
  const joined = screen.replaceAll(/[\s│┃╭╮╰╯─█]/g, "")
  // Without the borders and the padding at the row ends, only the line break itself can stand inside a text.
  const rows = screen.replaceAll(/[\s│┃╭╮╰╯─█]*\n[\s│┃╭╮╰╯─█]*/g, "\n")
  const broken = (text: string) => [...text].map((character) => RegExp.escape(character)).join("\\n?")
  const word = (text: string) => new RegExp(`(?<![\\w-])${broken(text)}(?![\\w-])`, "i")
  const found: string[] = []
  if (word(machine.user).test(rows)) found.push(`the user name ${machine.user}`)
  if (joined.includes(machine.home)) found.push(`the home path ${machine.home}`)
  const [host = ""] = machine.host.split(".")
  if (word(host).test(rows)) found.push(`the host name ${host}`)
  if (joined.includes("tui-uat-")) found.push("a sandbox path")
  if (/remote\.flywl\.sh\/|#p=/.test(joined)) found.push("a pairing link")
  // The word that starts the next row can be the rest of the domain, so the domain may also end at a line break.
  const invented = new RegExp(`^\\n?${broken("example.com")}(?![\\w-]|\\.\\w)`)
  for (const [address, domain = ""] of rows.matchAll(/[\w.+-]+\n?@([\w\n-]+(?:\.[\w\n-]+)+)/g)) {
    if (!invented.test(domain)) found.push(`the address ${address.replaceAll("\n", "")}`)
  }
  return found
}
