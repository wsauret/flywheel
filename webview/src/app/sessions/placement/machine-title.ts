/** The two parts of a machine's label. A source run labels its machine
 *  `dev (<host>)` in one string, which every paired device keeps, so the list
 *  header reads the host back out of it (PI-REMOTE-018). Any other label is
 *  the machine's own name, parentheses included. */
export function machineTitle(label: string): { readonly name: string; readonly host?: string } {
  const host = /^dev \((.+)\)$/.exec(label)?.[1]
  return host === undefined ? { name: label } : { name: "dev", host }
}
