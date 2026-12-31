---
description: Use when a live check must show what a client does while an answer is slow or fails.
disable-model-invocation: true
---

# Slow and Failed Answers

A live run on one machine gets each answer in milliseconds, so it never shows what a person sees while an answer is late or after it failed. This pass makes those moments last.

## When it applies

Run it when the change can alter what a screen shows: what a surface draws, where it draws it, or when a read, a save, or live output reaches it. Skip it when the change has no effect on a screen, such as work on storage, prompts, logs, builds, or documents, or when it changes only fixed words. Then write one line that says why, and stop there.

Cover the surfaces that the change touches, not the whole product. When the change is in code that many surfaces share, take one surface of each kind that uses it: a list, a search, a detail or a preview, a setting with a choice, and the transcript.

## Order an answer

Start the sandbox with `bun run uat:tui start ... --answers`. The gate then stands between the account service and every client of the sandbox. It works on macOS and Linux.

1. Run `bun run uat:tui answers <handle>`, do the action once, and run it again. It lists the requests since the last time, in the order that the clients sent them. An action often sends several: one that goes to another place first asks to go there, and the new place then sends its own. Test each request that a person waits for in a run of its own, the first one first, because each wait shows a different screen. `open` is the request that opens a project.
2. Run `hold <handle> <name>`, `fail <handle> <name>`, or `hold <handle> <name> --fail` for an answer that fails late. The order takes the next request of that name from any client, and only that one. Close the clients that you do not test. A client can ask again by itself after a failure, so give the order several times to see the failure that a person sees.
3. Do the action, and run `answers` again. Your observation counts only when the request is under `Held now`, or, for `fail`, when it left `Waiting for a request`.
4. Observe, then run `release <handle>`, which lets every held answer go and drops the orders that no request took, and observe again.

A client gives up on a read after 5 to 12 seconds and shows a failure of its own. Capture the waiting state before that, and order the hold again when you need more time.

## The pass

Record the screen before the action, while the answer is held, and after it arrived, and compare the three. Compare positions as well as words: note the row or the pixel offset of the lines around the change. On the web, take a screenshot in each state and look at it, at the width of a phone and of a desktop. The text of the page does not show that one thing covers another. A mark that says that something loads, opens, or updates exists only during the wait: find it in the held state, and check that each word of it and around it can be read, and that its arrival and its departure move nothing.

1. Slow answer. Fill the surface, hold its read, and do the action. The content that was there stays where it was, under its own name, with a mark that it updates. Nothing goes blank, nothing moves, and nothing is drawn over other text or shows through it. The controls still answer: press a choice again, or make another one, and the newest choice shows and stays. After the release the new content takes the place of the old. The selection, the focus, opened rows, a draft, and the reading position are as the person left them.
2. Overtaken answer. Hold the read, make a second choice whose answer arrives, then release the first. The screen still shows the second choice.
3. Failed answer, then Retry. The surface says what it could not read, gives the reason (`The test harness failed this answer.`), and offers Retry. An empty result, such as "no matches", an endless wait, or a wrong value in place of the reason is a defect. Hold the read again and press Retry: the surface shows that it tries again, and does not blank. After the release the content shows and the reason is gone.
4. Switch during a read. Change the session, project, profile, account, tab, range, or search while the new read is held. The old content keeps its old name until the new content replaces both. Check every name, title, and figure on the surface: one value of the old scope beside the name of the new scope is a defect. Then switch again and fail the read: the old content leaves, and the surface says why and offers Retry.
5. New output while the person reads. Open a long output that still grows, scroll up in it, and note the first visible line. Let more output arrive, and then let the work end. The same lines stay at the same rows, and the output stays open. Repeat it with the transcript scrolled up.

These are PI-INTERACTION-062 and PI-INTERACTION-298 in `docs/product-intent/interaction.md`, as a person sees them.

## Result

For each step and surface, give the request that you ordered, what the screen showed in each of the three states, and `passed`, `failed`, or `blocked`. Run every step on every surface that it has a meaning for, and name each step that you left out, and why. Report every defect that you saw, also one that no step asks about.
