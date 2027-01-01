/** How every client writes the added and removed lines of a diff, such as `+9` and `-3`. A side without lines is empty. */
export const lineCountWords = (added: number, removed: number) => ({
  added: added > 0 ? `+${added.toLocaleString("en-US")}` : "",
  removed: removed > 0 ? `-${removed.toLocaleString("en-US")}` : "",
})
