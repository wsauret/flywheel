---
description: Use when asked for an interactive page, a visual report, or an artifact that you cannot publish on claude.ai.
---

# Page Design

Input: what the person wants the page to show or do, and any page, screenshots, or feedback that already exist.

You build one self-contained HTML page and link it in your reply. A tap on the link opens the page over the chat in the web client, on a paired phone or in a desktop browser. No one outside the person's own devices can open it.

{{if:artifact&skill:claude-artifact}}
When the person wants the page on claude.ai, to share it or to collect comments on it, load the `claude-artifact` skill and follow it instead.

{{end}}
## Working loop

1. Read `references/method.md` with the skill tool's resource action before you write or revise a page, and follow it. It is longer than one window, so read on with `offset`. Where it says to publish, link the page in your reply.
2. Write the page as one `.html` file in the session scratch directory: a complete document with a doctype, a `<title>`, and charset and viewport metas. Give the file a name that says what the page is, because the person sees it and saves the file under it.
3. Check the page once, as the method's Process section states.
4. Link the page in your reply with a Markdown link to its absolute path, such as `[Load test results](/path/to/scratch/load-test-results.html)`. Write a space in the path as `%20`. Say in one sentence what the page shows, and ask for feedback in this chat.
5. When feedback arrives, revise the same file. Keep what works, and change only what the feedback asks for or needs. Say what changed, and link the page again. A page that is already open does not change, so the person opens it again.

## What the frame allows

The page runs its own scripts, alone in a locked frame. The frame refuses the rest without a message, so build around these limits:

- **No network.** No scripts, styles, fonts, images, or data from any address. Put every style and script inline, and every image and font in the file as a `data:` URI. Put the data in the page. When a library is worth its size, put its whole source inline.
- **No storage.** `localStorage`, `sessionStorage`, IndexedDB, and cookies are refused, and a script that reads one without a `try` stops there. Keep state in the page. It is lost when the page closes, so say so when the person enters something that they want to keep.
- **No way out of the page.** A link moves only to an `#anchor` in the page. Links to other pages, popups, form submission, downloads, printing, and `alert()`, `confirm()`, and `prompt()` do nothing. Handle `submit` in script, build a confirmation into the page, and show an address as text that the person can select.
- **The theme comes from `prefers-color-scheme`.** Nothing sets `data-theme` on the page.
- **At most 25 MB** for the whole file.
