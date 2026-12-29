# Two pages, or one signed-in browser for several agents

The commands here need agent-browser 0.44 or newer. An older personal installation hides the bundled one: `which -a agent-browser` (`where.exe agent-browser` on Windows) lists the bundled one last. When `agent-browser --version` is older, put the folder of the bundled one first on `PATH` in each command, also for the script below.

## Share one signed-in browser

One agent opens the browser with a profile folder of its own and leaves it open for all:

1. `agent-browser --session OWNER --profile DIR --headed open URL`, and the person signs in. `DIR` is a new folder in private scratch, not a copy of the person's profile, which can lose the sign-in.
2. `agent-browser --session OWNER close`, then the first command again without `--headed` and with `--idle-timeout 0`. The profile keeps cookies, local storage, and IndexedDB, and the browser is now hidden. `state save` alone does not carry IndexedDB, where many apps keep the sign-in.
3. `agent-browser --session OWNER get cdp-url` prints the address for the other agents. Whoever holds it can use the account, so share it only with them. When all are done, close `OWNER` and delete `DIR`.

Each agent then works in a tab of its own:

```bash
agent-browser --session NAME --cdp ADDRESS --pin-tab batch --bail "open URL" "tab keep live"
```

- `tab keep live` is required for each new tab. Without it, only the tab in front renders: animations stop, the page reports hidden and unfocused, and a picture shows an old state that the snapshot no longer has.
- `window new` opens a window without the sign-in. Use `tab new`.
- `tab_gone` means that the tab was closed or the browser was replaced, and `open` keeps failing. Run `tab new URL` and `tab keep live` in the same session; it needs no new name.
- The agents share the account and its clipboard. Read a copied value at once.

A dev server on another port than the sign-in accepts needs a browser of its own that maps the accepted address to it: `--args "--host-resolver-rules=MAP 127.0.0.1:5173 127.0.0.1:PORT"`, then open `http://127.0.0.1:5173`.

## Do several steps without a gap

`batch` runs a sequence in one process with real pointer and key events, for example `batch --bail "hover #menu" "wait 300" "screenshot menu.png"`.

## Compare two pages side by side

`scripts/side-by-side.ts` runs steps in two open sessions at the same time, saves one picture with both pages at the same drawn size, and prints how the size, position, and computed styles of the named elements differ:

```bash
bun "$HOME/.flywheel/defaults/skills/agent-browser/scripts/side-by-side.ts" <<'JSON'
{
  "out": "menu.png",
  "left":  { "session": "NAME-theirs", "elements": ["[role=menu]", "[role=menuitem]"] },
  "right": { "session": "NAME-ours", "elements": [".menu", ".menu button"], "steps": [["click", ".more"], ["wait", "300"]] },
  "steps": [["click", "[aria-label=More]"], ["wait", "300"]]
}
JSON
```

When that file does not exist, read the script with the skill tool's resource action, save it in scratch, and run it from there.

- `steps` are commands of `batch`, each as an array of words. `elements` are selectors or refs. The first left element is compared with the first right element, and so on, and the picture shows the area around all of them. Without `elements` it shows both windows whole.
- `steps`, `elements`, and `viewport` go at the top level when both sides share them. A side can replace them.
- `viewport` is `[width, height, scale]`, by default `[1440, 900, 2]`. Each run sets it on both pages. A page with another browser zoom is converted, so the printed numbers compare directly. Style lengths under an ancestor with the CSS `zoom` property are not converted; sizes and positions are.
- `pad` is the margin around the elements, by default 24. `zoom` enlarges the picture. `label` on a side names it in the picture.

Look at the picture each time. The numbers cover only the elements that you name.