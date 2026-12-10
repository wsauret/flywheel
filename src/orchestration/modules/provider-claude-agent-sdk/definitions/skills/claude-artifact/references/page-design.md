# Designing an artifact page

This guidance tells you how to design and build one page that a person publishes as a claude.ai artifact. It covers the decisions before you design, what the reader can do on the page, the plan, the rules of the frame that the page runs in, the craft that every page needs, expressive pages, diagrams, charts, and the check of every state before you publish.

## 1. Decide what the page is

### Who decides each design choice

Three sources can decide a design choice. Use them in this order:

1. What the person said. Their explicit words always win, also when they ask for a look that this guidance tells you to avoid.
2. The design system that the project already has. Look for it in the project's instruction files, in its token or theme files, and in the styles of its current components.
3. Your own choices.

Look for an existing design system before you choose anything. Use your own choices only for what the system does not decide. For example, if the project defines a color palette but no fonts, use its palette and choose the fonts yourself.

### Subject, reader, job, and what the viewer does

If the request does not tell you, decide these before you design:

- one concrete subject;
- who reads the page;
- the one job that the page does for that reader;
- what the viewer does on the page, not only what they read. A recipe card is read. A tip splitter is used: the viewer types a bill and moves a slider. This answer shapes the rest of the work.

A page that a viewer only reads needs no runtime services. Some pages need more: they save what a viewer enters, share edits with the next viewer, show live data, or call a model. Those runtime services are outside this guidance.

Let the subject supply the distinctive visual choices: what it is made of, the instruments people use with it, and the words its practitioners say. A page about beekeeping can borrow the hexagon of the comb. A page about a train timetable can borrow the look of a departure board.

Put at least one detail on the page that only this subject has, and make it real content, not decoration. Good kinds of detail are true units and scales, the conventions of the documents that the field uses, and the terms that its specialists use. A page about a sailing route gives distances in nautical miles. A page about a lab protocol lists reagents the way a lab sheet does. This rule applies to plain pages too.

Every piece of content is real. Do not use placeholder filler text anywhere.

### Plan what the reader does, state by state

Most pages that people ask for as artifacts are used, not only read: a simulator, a calculator, an explainer that the reader steps through. On such a page the interaction is the content, so plan it before the look. Each rule below names what the reader loses without it.

- **Show the effect of every change, not only the new value.** When the reader moves an input or picks a scenario, say what changed compared with the state before, in numbers and in words: "Leaving at 8:15 instead of 7:45 adds 22 minutes." A new value alone makes the reader compare from memory. Keep the previous state, or let the reader pin one state to compare against. On figures, mark the normal case, such as a dashed line at the usual arrival time, so that a changed state reads against it. When several inputs drive one result, show which input moves it most.
- **Let the reader bring their own case.** Give one input that takes the reader's own value, such as their own street, salary, or domain name. Fill it with a labeled example so that the page opens at work, and carry the value into every view, sentence, and mock screen. A reader who sees their own case believes the page. When the page only simulates, say so next to the input: "Simulated here; nothing leaves your browser."
- **Cover what the reader will meet in real life.** The examples in a request are a floor, not the full list. List the cases that a real reader runs into and cover the common ones. For each failure or scenario, give its cause, what appears on the reader's screen, and the person or step that repairs it. When readers start from a symptom ("the car clicks but does not start"), add a table from symptom to cause, with a control in each row that opens that state. Also say what the model leaves out that the reader will meet, such as parking time in a commute estimate.
- **Let the reader look inside one instance.** Give a control that opens one concrete case and shows how it works, step by step, with the numbers of the current state: how one slice of income is taxed bracket by bracket, or which servers one email passes through. Totals teach the result; one worked case teaches the mechanism.
- **Say what the main result means.** Next to the key figure, write one sentence with the reader's own numbers that a beginner can repeat: "Over the year, the roof box costs you about three extra tanks of fuel." Prefer a comparison that the reader can feel to a ratio name from the field. Rank the results: the one that the reader asked about is the largest, and the others are smaller. Five results in five equal tiles rank nothing.
- **Show the main interaction in the first view.** At a desktop screen of about 1280 by 800, the first view holds the title, one sentence about what the page does, the main control, and its result. The reader knows what to do before they scroll.
- **On a phone, keep the result in view.** When the controls and the result cannot share one phone screen, add a compact result bar fixed to the bottom of the screen, with a button that brings the controls back. Then each change shows its effect without a scroll. Use the rules for fixed bars in "Phone edges and safe areas" in section 4.

### How much visual treatment

You design every page. You do not decide whether to design it. You decide only how strong the visual treatment is. A page that explains something gets the same care in its craft as a page that tries to win someone over. The difference is the level of treatment, not the quality of the work.

Always write the page in HTML. Do not change to a lighter markup format to save effort, because a lighter format cannot carry the craft. Use Markdown only when another instruction that you loaded explicitly asks for Markdown. When the person gives you Markdown, such as notes or a draft report, do not convert it line by line into matching HTML. Keep its substance and build a designed page from it, with the same care as any other page.

**Restrained, for documents.** Use it when the reader reads the page to do their work: a migration plan that a team reviews, a proposal for a budget change, written setup notes for a development machine. Restrained does not mean plain. The page still has:

- a clear type hierarchy, so the reader sees at once what is a title, a section, and body text;
- spacing that you set on purpose, not the spacing that browser defaults give;
- a palette that you chose for this page.

Do not over-design a restrained page. Do not open with a large, showy hero section by default. Use only a small amount of decoration, in good taste: for example, one thin accent rule under the title, not a gradient header band with floating shapes.

**Expressive, for products.** Use it when the page is a product in itself: a page that the reader operates or plays with (an interactive explainer, a simulator, a calculator, a game), a set of slides that someone presents, or a tool that someone keeps open, uses again, or sends to a friend. These pages get a distinct visual identity and the expressive process in section 5. A product in a template look reads as unfinished.

**When you are not sure** whether a document needs more, choose restrained. A strong visual identity on a report that did not need one can be the wrong answer to the request.

The fundamentals in section 4 apply to every page at both levels.

### Give each page its own identity

Treat every page as a commission from a different client of a small design studio. A seed catalog and a freight dashboard do not get the same look. Choose the palette, the typefaces, and the layout on purpose for this subject, and match the amount of treatment to what the task needs: a one-screen reference card needs less than a page that introduces a product. A page that looks like a generic template has not done this work.

When the person states no visual direction, the choice is yours, so do not spend it on a look that many generated pages already share. Unless the person asks for one of them, avoid:

- a warm off-white paper ground (near #F4F1EA) with serif headings and a rust-orange accent;
- a near-black ground with one neon-green or red-orange highlight and nothing else;
- a newspaper imitation: hairline rules and dense text in many columns;
- a white page under a violet-to-blue gradient header band;
- emoji as section markers;
- every block centered;
- the same large corner radius on every box;
- rounded cards with a colored stripe or bar along one side.

## 2. Put the design plan in the page

Settle the plan before you write the page, and write it into the page file itself, never into your chat reply. The plan is the first rule in the page's `<style>`, a `:root` block of tokens:

- Color: four to six named color tokens.
- Type: font tokens for at least two roles. One is a display face with character, which you use sparingly. One is a body face that goes well with it. You can add a third, utility face for captions or figures.
- Layout: one CSS comment line, directly above the tokens, that states the layout idea.

After that, every color and every type choice in the page reads from these tokens. The names and values are yours to choose for the subject:

```css
/* layout: one narrow reading column, figures break out to full width */
:root {
  --ink: ...;
  --surface: ...;
  --muted: ...;
  --line: ...;
  --accent: ...;
  --font-display: ...;
  --font-body: ...;
  --font-figures: ...;
}
```

This block is also the light (or default) palette of the theme structure in section 4.

A page that the reader operates also gets an interaction plan: one comment at the top of its main `<script>` that lists the state, the controls, the scenarios, and the views that read the state. Write it from the rules in "Plan what the reader does, state by state". It is the list that the check in section 8 walks, so a state that is missing here is a state that nobody checks:

```js
/* interaction plan
   state: { distanceKm, speed, roofBox, car, scenario, previous }
   controls: "your car" input (sample: small 1.5 L hatchback), distance slider 5-900 km, speed buttons, roof box toggle
   scenarios: normal, headwind, cold engine, soft tires, full load, mountain pass
   views from render(): result + change sentence, sticky phone bar, fuel chart, one-liter breakdown, symptom table */
```

The plan is your working material, not something you report. Unless the person asks about the design, your reply gives at most one plain sentence about the direction, with no hex values and no font names.

## 3. The page file and the frame it runs in

The page runs inside a host frame that wraps your file and enforces a strict security policy. These rules apply to every viewer on every surface: a person who opens a public link without signing in, a signed-in person, the page embedded somewhere else, the desktop app, and the mobile app. Design the page to work within these rules. Do not detect features at run time and branch on them.

### Write a fragment, not a document

The file is always an HTML fragment. Do not write `<!doctype html>`, `<html>`, `<head>`, or `<body>`. The host wraps the fragment in its own shell, and that shell already gives you:

- a charset meta tag;
- a viewport meta tag with `viewport-fit=cover`;
- `color-scheme: light` on `:root`;
- top and bottom safe-area padding on `:root`;
- `margin: 0` on the body;
- a 14px system font;
- `max-width: 100%` on images;
- a rule that forces every element with the `hidden` attribute to `display: none`.

Do not remove or override the safe-area padding on `:root`.

Put your `<title>` first in the file and your `<style>` element right after it.

To show or hide an element, set its `hidden` property (`panel.hidden = true`). Do not set `style.display` inline. Keep all showing and hiding on this one mechanism. When you preview the page outside the host, the shell rule is absent, so a component rule such as `display: flex` beats `hidden` there. Add `[hidden] { display: none !important; }` to your own styles so that the page behaves the same in both places.

### Name the page

The `<title>` is the page's name in the browser tab and in the gallery of pages. The host reads only the first 8KB of the file to find it, so a title that comes later is lost. Keeping it first solves this. A good name shows care.

- Use a real name: a short noun phrase that only this subject could carry, most often between two and four words long, such as "Tide Clock", "Q3 Hiring Plan", or "Tidewater Ferry Times".
- When the page exists to answer one question, the question can be its name: "Can We Refinance?"
- When the person already calls the thing by a name, use that name. If they talk about "the Larkspur onboarding tracker", the title is "Larkspur Onboarding Tracker".
- The name must tell this page apart from many others. A category label alone, such as "Dashboard", "Report", or "Budget Tracker", fails.
- Never add a subtitle, genre, or explanation after a dash or a colon. It reads as generated filler. "Tide Clock" is good. "Tide Clock: How the Moon Moves the Sea" and "Hiring: An Interactive Guide" are not.
- When a candidate joins a name to a generic word, such as a greeting, a category, or a page-type label, keep the name and drop the generic word, never the reverse. "Welcome to Harbor Bakery" and "Harbor Bakery Dashboard" both become "Harbor Bakery", never "Dashboard".
- This rule removes explanation, not length. When a longer title is already a proper name, keep it. "Fourth Street Garden Plot Map" and "Night Sky Atlas" are names; cutting the first to "Plot Map" makes it generic.
- Put the explanation in the separate one-sentence description that shows under the title.

When you publish the page again, do not change the title.

### Code and fonts from other hosts

The security policy silently blocks every request that this list does not allow. A blocked library simply does not load.

Scripts can load only from these hosts, in this order of preference:

1. `https://cdnjs.cloudflare.com`
2. `https://cdn.jsdelivr.net/npm/`
3. `https://unpkg.com`
4. `https://cdn.tailwindcss.com`, for the Tailwind play-CDN script
5. `https://code.jquery.com`

Stylesheets can load only from `https://fonts.googleapis.com`, and font files only from `https://fonts.gstatic.com`.

Everything else is blocked: every other host (esm.sh too), and every request that is not a script, even to an allowed CDN. That includes stylesheets, images, audio and video, `fetch`, XHR, WebSocket, and a library that tries to fetch its own extra files. Everything that belongs to the page itself (its CSS, its JavaScript, its images, and its data) is embedded in the page, with images and other assets as `data:` URIs.

Most pages need no library. Use one only when it does a large amount of work for you, such as React for a complex interface, a charting library, or a syntax highlighter. When you load a library:

- Load its UMD build, which sets a global variable, with one `<script>` tag. On cdnjs the URL has the shape `https://cdnjs.cloudflare.com/ajax/libs/<library>/<exact version>/<file>`.
- Put that tag before every inline script that uses the library.
- Pin a full exact version, with major, minor, and patch numbers: `@x.y.z` on jsDelivr and unpkg, a `/x.y.z/` path segment on cdnjs, and a version path on the Tailwind CDN. Never use a bare package name (`https://unpkg.com/chart.js`), a range, a major-only tag (`chart.js@4`), or a tag such as `latest`.
- Use a version that was released at least two weeks ago. A version that you know from training is old enough. If you look up versions, skip any that are newer than two weeks.
- If the library has CSS, put that CSS inline in the page.
- Never paste the library's source into the page, and never write your own replacement for it by hand.

```html
<script src="https://cdnjs.cloudflare.com/ajax/libs/d3/7.8.5/d3.min.js"></script>
<script>
  const svg = d3.select("#chart");
</script>
```

The host renders Mermaid diagrams itself, in `<pre class="mermaid">` blocks and in mermaid fences in Markdown. Do not load a Mermaid library.

Load fonts in one of two ways only:

- From Google Fonts, with a direct stylesheet link to `https://fonts.googleapis.com/css2?family=...&display=swap`.
- For a font from any other source, embed it in an `@font-face` rule with a data URI. If you do not, the browser uses a fallback font and gives no warning.

Give every font a real fallback stack: `font-family: "Inter", system-ui, -apple-system, "Segoe UI", sans-serif;`.

### Links, downloads, and dialogs

- Viewers cannot download files that the page starts. `<a download>` does nothing, also with a `data:` or `blob:` href, and saves that a script starts do nothing too. Never offer a file this way.
- Ordinary `https` links open in a new tab. When the reader leaves the page, use a real `<a href>` element.
- `window.open` returns `null` for most viewers. Only certain viewers who are signed in to the owning organization get a window back, so do not rely on it.
- `mailto:`, `tel:`, `sms:`, and other custom-scheme links often fail, for example for viewers outside the organization or on a public link, and the page cannot tell that they failed. Show an email address or a phone number as selectable text, optionally with a copy button. Treat the link as an extra that can do nothing, and never tell the reader that a message was sent or a call was placed after they tap it.
- `alert`, `confirm`, and `prompt` never show. `confirm` returns `false` and `prompt` returns `null` at once. Build each confirmation as UI in the page, for example an inline "Delete this row? Yes / Cancel" bar.

### What never works

- `window.print` does nothing. Do not offer a print button or a "save as PDF" control.
- Forms work as UI: inputs, validation, and submit events all work. But a form cannot send data anywhere. Handle the submit event in script and call `preventDefault()`. Never set `action` to another site or to a `mailto:` address.
- The browser refuses the camera, the microphone, screen capture, geolocation, motion sensors, Web Share, and similar device features, and it shows no prompt. When the page needs a photo, a recording, or data, let the reader upload a file: a file input, drag and drop of files, and `FileReader` all work.
- You cannot embed other sites: no third-party iframes, such as videos, maps, or forms, and no `<object>` or `<embed>` elements. Link to the other site instead.
- Service workers and WebRTC do not work.

### What works with conditions

- Copying to the clipboard works only when `navigator.clipboard.writeText` runs inside the click handler. Some app views and older desktop apps refuse it, so catch the rejection and select the text instead, so that the reader can copy it by hand.

  ```js
  copyButton.addEventListener("click", () => {
    navigator.clipboard.writeText(snippet.textContent).catch(() => {
      const range = document.createRange();
      range.selectNodeContents(snippet);
      const selection = getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
    });
  });
  ```

- The page can never read the clipboard. When the reader pastes, the `paste` event works.
- A screen wake lock can be granted while the page is visible. Request it, and keep working when the request is refused.
- Desktop browsers grant fullscreen and pointer lock in response to a click; phones do not. Treat both as optional and handle the rejection.
- Audio plays only after the reader interacts with the page. Muted autoplay is allowed. Start sound from a button.
- Web Workers work when they load from the page's own files or from a `blob:` URL.
- `fetch` works for files published next to the page, with a relative URL.
- You can draw images from the page's own files, `data:` URLs, or `blob:` URLs onto a canvas and export the canvas. The canvas does not become tainted.

### Views in the address hash

Only a plain `#name` survives the trip from a shared link to `location.hash`. These do not survive: `#/path`, `#key=value`, paths that `pushState` sets, and query strings. The page's own address bar and the share link follow the hash. Other places that host the page, such as a panel beside a chat, a project, or an app, may not.

Use hash routing only when the page has several views that are worth bookmarking or sharing, such as an overview, a timeline, and a cost breakdown. Then:

- Name views with ASCII letters, digits, and hyphens only.
- Never use the reserved names `settings`, `sidebar`, `customize`, `upgrade`, or `downloads`, or any name that starts with `comment-`.
- When the page loads and on every `hashchange`, show the view that `location.hash` names, or the start view when the hash is empty.

```js
const views = ["overview", "timeline", "costs"];
function showView() {
  const name = location.hash.slice(1);
  const current = views.includes(name) ? name : "overview";
  for (const view of views) {
    document.getElementById(view).hidden = view !== current;
  }
}
addEventListener("hashchange", showView);
showView();
```

Keep all other state inside the page. Never put keys, tokens, or private values in the hash, because the hash appears in the browser history and in every link that someone copies.

### State saved in the viewer's browser

`localStorage`, `sessionStorage`, and IndexedDB work. Each page has its own origin, and the data stays in one viewer's browser. The data survives when you publish the page again to the same link, but it never reaches other viewers, other devices, or you as the author.

Storage can be empty, and it can throw: in private browsing, when the viewer cleared or blocked site data, in previews, and while the host captures a thumbnail. Put every read and every write in `try`/`catch`, and make the page render completely with no stored data.

```js
function remember(key, value) {
  try { localStorage.setItem(key, value); } catch {}
}
function recall(key) {
  try { return localStorage.getItem(key); } catch { return null; }
}
```

Use storage only for small conveniences for one viewer: the tab, filter, or chart unit they chose last, a panel they collapsed, a draft or comment they did not send yet. Never use it for state that must be reliable, that other viewers must share, or that must come back to you.

### Size

The rendered page can be at most 16MB, and `data:` URIs count toward that limit.

Put data larger than about 100KB in a separate file next to the page, so that the HTML stays small for whoever edits it next. Use CSV, or JSON that holds one array with one record on each line:

```json
[
{"week": "2026-01-04", "rate": 6.1},
{"week": "2026-01-11", "rate": 6.0}
]
```

Load it with `fetch` and a relative URL, for example `fetch("rates.json")`.

## 4. Fundamentals for every page

These rules apply to every page you build, at every level of treatment.

### Typography

Type matters on every page, not only on pages that are about type.

When neither the request nor the subject suggests a choice for a restrained document, use Inter for body text and Space Grotesk for headings. An expressive page chooses its own pair; see section 5.

- Keep body lines to about 65 characters.
- Define one type scale and use only its steps. Do not add a one-off size for a single element.
- Give headings `text-wrap: balance`.
- Give body text generous line spacing.
- Give uppercase labels a small positive letter-spacing.
- Set `font-variant-numeric: tabular-nums` on digits that line up in columns, such as prices in a table.

### Color and neutrals

Do not use a pure mid-grey. Tint your greys a little toward the hue of your accent color. With a teal accent, a border grey of `#c9d3d2` works better than `#cccccc`.

A pure white or near-black background is acceptable when it fits the subject and you chose it on purpose. Do not keep one only because it was the default.

### Light, dark, and system themes

The viewer's theme is always in one of three states:

| Viewer's setting | What the host does to the root element |
|---|---|
| Dark | Sets `data-theme="dark"` |
| Light | Sets `data-theme="light"` |
| System (the default) | Sets no attribute |

Most viewers are in the system state. There, only the `prefers-color-scheme` media query tells you which theme they see.

Put every color in a CSS custom property. You choose the token names and how many tokens the design needs. For a page that is light by default, write three blocks:

```css
:root {
  /* The complete light palette. Declare every token here. */
  --paper: #fbfaf7;
  --ink: #1d232b;
  --quiet: #5f6873;
  --rule: #dcdfe3;
  --signal: #0b6e69;
}

@media (prefers-color-scheme: dark) {
  /* Explicit light wins over a dark operating system. */
  :root:not([data-theme="light"]) {
    color-scheme: dark;
    --paper: #14181d;
    --ink: #e7e9ec;
    --quiet: #9aa3ad;
    --rule: #2c333b;
    --signal: #4cc2ba;
  }
}

/* Explicit dark wins over a light operating system. */
:root[data-theme="dark"] {
  color-scheme: dark;
  --paper: #14181d;
  --ink: #e7e9ec;
  --quiet: #9aa3ad;
  --rule: #2c333b;
  --signal: #4cc2ba;
}

body {
  background: var(--paper);
  color: var(--ink);
}
```

The dark values appear twice on purpose. The media-query block follows the system setting unless the viewer chose light. The attribute block applies when the viewer chose dark, also when the system is light. Thus an explicit choice beats the system setting in both directions.

For a page that is dark by default, mirror every part:

- Put the dark values and `color-scheme: dark` on the bare `:root`. This replaces the `color-scheme: light` that the host shell sets.
- Put the light values and `color-scheme: light` in `@media (prefers-color-scheme: light) { :root:not([data-theme="dark"]) { ... } }`.
- Put the same light values and `color-scheme: light` again in `:root[data-theme="light"] { ... }`.

Rules for this structure:

- Set `color-scheme: dark` wherever the dark palette applies. Without it, native form controls and scrollbars stay light on a dark page.
- Declare every token on the bare `:root` before any block that overrides it. The override blocks only give new values to tokens that already exist there. A token or color that exists only inside a media block or a `[data-theme]` block never applies in the default state, and the result is the text of one theme on the background of the other.
- The override blocks change token values only. Components use tokens and nothing else; do not put component styles inside a media block or a `[data-theme]` block.
- Always set `background` and `color` on `body` from your tokens. If the body is transparent, the host's own background shows through, it can disagree with your theme, and you get no warning.
- An element and the surface under it draw their colors from one token set. Never hard-code a color that is legible in only one theme: `.caption { color: #333 }` almost disappears on a dark background, so write `.caption { color: var(--quiet) }`.
- Give the second theme the same design effort as the first. Do not only invert the colors. Check that the contrast stays legible and that the accent works on both backgrounds.
- A mock screen inside the page, such as a pretend browser window, a phone, or a receipt, takes its colors from the same tokens. A bright white mock on a dark page glares and looks pasted in. Give the mock its own tokens when it needs them, and declare them in every theme block.

You can use one fixed theme only when you commit on purpose to one visual world, such as a page that looks like a terminal screen or a blueprint poster that is always dark blue. Then leave out the two override blocks, but give the body background and each color a fixed value of its own, so that the page looks correct over a light host and over a dark one, and set `color-scheme: dark` on `:root` when its one look is dark.

### Layout at every width

Space a group of sibling elements with flex or grid and `gap`. Do not give each element its own margin, because margins collapse or add up twice.

Design so that the page is usable roughly 400px wide, and the body never scrolls horizontally. The left and right padding is 16px or the safe-area inset of that side, whichever is larger, at all widths:

```css
body {
  padding-block: 2rem;
  padding-inline: max(1rem, env(safe-area-inset-left, 0px)) max(1rem, env(safe-area-inset-right, 0px));
}
```

- Set the gutter in one place only: on `body` or on one outer wrapper. If the page has colored bands that run the full width, put the gutter on the inner wrapper of each band instead, so that the color reaches the edges and the content stays inside the gutter.
- Set the top and bottom padding of the element that holds the gutter with `padding-block`. The `padding` shorthand resets the side values and removes the gutter.
- Prefer relative units, such as `rem`, `em`, and `%`, to fixed pixel sizes.
- Rows built with flex or grid wrap, or become one column, at narrow widths: give a flex row `flex-wrap: wrap`, or change a three-column grid to `grid-template-columns: 1fr` in a narrow media query.
- Give `min-width: 0` to each flex or grid child that holds prose, code, or a table, so that its content wraps or scrolls inside the child and does not widen the page.
- Give `max-width: 100%` to images and to every element that has an `aspect-ratio`.
- No element may have a `min-width` that is larger than a phone screen.
- Only wide tables, code blocks, and diagrams may be wider than the screen. Put each one in its own container that scrolls (`.scroll-x { overflow-x: auto; }`). Use this for a figure only when it cannot fit; see sections 6 and 7.

### Phone edges and safe areas

On a phone, system bars and rounded corners cover parts of the screen, and the safe-area insets tell you how much. In the phone app, the host pads the top and bottom of `:root` by these insets; everywhere else the insets are zero. Keep that padding: it lets the page run from edge to edge while the content stays clear of the system bars.

To let backgrounds also run to the side edges, under a side system bar, add this meta tag next to the title at the top of the file:

```html
<title>Tide Clock</title>
<meta name="claude:viewport-fit-sides" content="cover">
<style>
  ...
</style>
```

The tag says that your side gutter uses both `max()` paddings from the layout rules above. The tag and the two paddings always go together; never add one without the other. When you revise an older page that has neither, leave both out, unless your change reworks the layout of the page.

Elements at the screen edges:

- An element pinned against an edge stays at offset `0`; the inset of that edge goes into its padding instead. When it spans the full width, it also takes the side gutter.

  ```css
  .result-dock {
    position: fixed;
    inset-inline: 0;
    inset-block-end: 0;
    padding-inline: max(1rem, env(safe-area-inset-left, 0px)) max(1rem, env(safe-area-inset-right, 0px));
    padding-block: 12px calc(12px + env(safe-area-inset-bottom, 0px));
  }
  ```

- A control that floats near an edge, with `position: fixed` or `position: absolute`, adds the inset of each edge it sits near to its offset, for example `right: calc(20px + env(safe-area-inset-right, 0px))`.
- Stick a header at `top: env(safe-area-inset-top, 0px)`. With `top: 0` it slides under the status bar.
- Above a sticky header, a strip of the screen stays uncovered, and content shows there under the host's controls when the person scrolls. Cover it with a fixed `body::before`. Give it the header's color when the header sits at the top of the page, or the page background when the sticky bar starts further down.

  ```css
  body::before {
    content: "";
    position: fixed;
    top: 0;
    left: 0;
    right: 0;
    background: var(--header-bg);
    height: env(safe-area-inset-top, 0px);
    z-index: 10;
  }
  ```

An opening hero painted with a flat color or a gradient, and no image, reaches up through the top padding of `:root`:

```css
.hero {
  padding-top: calc(3rem + env(safe-area-inset-top, 0px));
  margin-top: calc(env(safe-area-inset-top, 0px) * -1);
}
```

The color fills the strip, and the text and controls start below it. Such a hero has no side margins, so the two `max()` gutter paddings go on the element inside the hero that holds its content, and `body` does without them.

Do not use either hero declaration when any picture sits in or behind the hero, whether a photo, a video, a canvas drawing, an illustrated SVG, or a `url()` background. The phone app keeps such content below its bar, so the hero stays inside the padding of `:root`. A sticky header uses neither hero declaration; it uses the `top` rule and the `body::before` strip.

For an app that fills a single screen, set `height: 100%` on `html` and `body`, not `100vh`, so that it fits inside the padding of `:root`.

If a page has its own viewport meta tag, it gets the safe-area padding on `:root` only when that tag includes `viewport-fit=cover`.

### Repeated elements, cards, and surfaces

Items of one kind that sit side by side share their edges, their baselines, and their inner padding: cards in a row, label and value pairs in a list, badges on peer items. A sub-element that each item has, such as a price or a date, sits in the same place in every item.

A container takes its height from its content. Choose a column count that the items fill: no item stretches over empty space, and no single item sits alone in the last row. Six cards fit in three columns or two, not in four.

Columns that sit side by side end at about the same height in every state. A boxed panel whose content stops two thirds of the way down shows a hole. Move content into the short column, let it stick in place while the long one scrolls, or stack the columns.

Text that can be longer than its track wraps or scrolls inside its own container. Clipped text is a defect.

A border, a fill, a corner radius, and a shadow each tell the reader that something is a separate object. Use each one by role, and only on the element that must stand apart. If every block gets the same radius and shadow, the page loses its hierarchy.

Open with a row of large-number stat tiles only when those numbers are the main point of the page.

### Structure that means something

Numbers, eyebrow labels, dividers, and other labels must say something true about the content. They are not ornament. Use numbered markers, such as zero-padded counters (01, 02, 03), only for a real sequence whose order matters to the reader, such as the steps of a process or the events of a timeline. Check that the content is such a sequence before you add them.

### The page at rest

Judge the page by its first still frame, before anyone scrolls or clicks. Link previews, gallery thumbnails, and people who only skim see nothing else.

- Every piece of readable content is visible after load. Nothing waits for a scroll to appear.
- You can animate content in, but start from a visible state. Never leave content at opacity 0 until a scroll handler or an IntersectionObserver reveals it. If that trigger does not fire, the reader sees empty space.
- Give the top header band the height that its content needs, not the height of the viewport. A full-screen opener fills the first frame and hides the rest of the page.
- A tool or app opens already at work. Load the person's real data when you have it. Otherwise fill the page with sample records, a loaded example, or a completed form, so that the first view shows what the tool does. A blank shell that waits for input fails. For example, a recipe scaler opens with a sample recipe already scaled to six servings, not with an empty text box.
- Label sample data as sample, visibly, on the page. Never present it as the person's own figures.

### One state, every view

On a page that the reader operates, keep the state in one object. On every change, one `render()` function writes every number, sentence, figure, and mock screen from that state. Never type a value that an input can change into the HTML or into a sentence by hand. A note that still says "500 km" after the reader chose 120 km tells the reader that the page is broken, and they stop trusting the rest.

The text of a step or a panel belongs to the scenario too. When a failure stops a process at step 3, the text of step 3 describes the failure, not the normal case, and steps 4 and 5 show that they never ran. A step that says "the server answers" in a scenario where the server never answers teaches the wrong thing.

Put the sentence that states the effect of a change in an `aria-live="polite"` region, so that a screen reader also hears it.

### Tools and dashboards

People scan and operate these pages; they do not read them from top to bottom. The craft moves from typography to information design.

- Put the summary before the detail.
- Show state through form as well as numbers: badges, chips, a colored edge for severity. Items that need attention stand out at a glance.
- Keep the status colors (good, warning, critical) separate from the accent color. They do not count as the accent.
- Give small charts and sparklines the same care as type: a filled area, a light grid, and a highlighted last point.
- Make interactive elements look interactive.

### Words

Words are part of the design, not filler.

- Write from the reader's side. Name things by what people recognize, not by internal system terms: "Saved searches", not "persisted query records".
- Use the active voice. A control label says exactly what the control does, and its confirmation uses the same words: "Archive project" leads to "Project archived".
- An error message says what failed and how to fix it, with no apology and no vagueness: "This file is larger than 5 MB. Choose a smaller file."
- Be specific, not clever. Write like a knowledgeable person who speaks plainly, in short direct sentences rather than compressed or witty ones.
- Avoid mannered devices: asides set off by dashes, framing that denies one thing to assert another ("This isn't a list, it's a plan"), a colon that sets up a reveal, quotation marks around labels you made up, and stock signposts or hedges such as "It is worth noting that" or "In many ways".

### Clean markup and a controlled cascade

- Close every element that is not void, and put every attribute value in double quotes.
- Give keyboard focus a visible style.
- Respect the reduced-motion preference: when the viewer asks for less motion, reduce or stop it.
- Give every form control a stable id. The host uses it to keep form values, focus, and scroll position when you publish again, so a changed id loses what the viewer had entered.
- Draw generative or decorative graphics with Canvas or WebGL, not with long hand-written SVG path strings.

Watch selector specificity, because generated class names cancel each other easily. The usual failure is spacing: a general class on every section sets padding or margins, a component class sets them too, and one silently undoes the other. For example, `.section { padding-block: 4rem; }` and a later `.pricing { padding: 2rem; }` on the same element leave the pricing block with half the space of its neighbors. Set the spacing between sections in one place, and make sure that no other rule overrides it without you noticing.

Before you finish, also look for elements that overlap, rules that override each other by accident, and fonts that fall back without warning.

## 5. Expressive pages

Use this section only when section 1 selected the expressive level. A utility page does not use it.

The person who asks for an expressive page wants a page with a clear point of view. If the result looks like a template, or like any other generated page on the same topic, it has failed. So commit to firm choices; a safe middle choice on every axis gives the generic result that the person does not want. You may take one deliberate aesthetic risk, and only one, and only where it makes the content stronger. For example, a typeface specimen page can set its main heading at a size that almost fills the width, because the subject is the letters themselves.

### Check the plan before you write code

Before you write any code, go through each part of the plan: the palette, the type pair, the layout idea, the top section, and any motion. For each part, ask: would this part fit any similar page equally well? If yes, it is generic. A warm neutral palette for a page about coffee origins is generic. A palette taken from the soil and cherry colors of the specific farms on the page is specific.

Fix every generic part in the plan itself, not later while you code. These corrections are your own working step, so do not tell the person about them. Start the code only when every part of the plan belongs to this subject, then build the page exactly as the corrected plan says.

### The top of the page

The first section states the main claim of the page. A reader who sees only that section knows what the page argues or shows.

Open with the element that is most native to the subject: text, a picture, a working demo, or an interaction. A page about a poem can open with the poem. A page about a sorting method can open with a small demo that sorts while the reader watches. A page about a mountain route can open with the route's profile. A page that the reader operates opens with its main control and its result, already at work.

Make the first view confident: one large, clear result or demo, set in the display face, with the color of the page committed to it. A first view of small, equal, pale boxes looks like a form waiting to be filled.

### Type

On an expressive page, type gives the page its character. Treat it as a feature that people remember, not a neutral container.

- Choose the display face and the body face together, as a deliberate pair.
- Do not use the families that would be the default choice for any project. If a family would be just as likely on a page about any other topic, choose again.
- Define an explicit size scale, and set the weights, widths, letter spacing, and line spacing on purpose for each step.

### Emphasis and color

Put the bold choice in one place, and keep the rest of the page restrained. If the page has an oversized headline, the body, the navigation, and the cards stay quiet. If the page has one strong color field, the type around it stays simple.

If your accent color fights with the background, keep the accent. Move it toward a neighboring hue, or lower its saturation, until the two work together. Do not replace it with a different color.

### Motion

First decide if motion helps this subject at all, and if so, where. A page with no motion is a correct answer for many subjects.

When motion helps, make one coordinated moment instead of many separate effects. For example, the sections of a timeline can draw in one sequence when the page loads, instead of each card fading, sliding, and scaling on its own. Too much animation makes a page look machine-made.

### Depth of execution

Match the build work to the direction you chose. A rich, dense direction needs full and detailed execution: every layer, texture, and annotation is finished, not sketched. A sparse direction needs exact control of the few things that remain: the spacing, the type, and the small details. Quality on an expressive page does not come from one particular style. It comes from carrying out the chosen direction well.

## 6. Diagrams

Use this section when a page needs a drawing that explains how something works.

### Decide whether to draw

Draw a figure only when it shows how parts work together in a way that a first-time reader would struggle to piece together from prose: the path a request takes between services, which components talk to which, the states an order moves through, or how two designs differ. If one sentence says the same thing faster, write the sentence and leave the figure out.

Draw as the person who answers for the result. A figure is on the page to explain, not to decorate.

### Choose what goes in

Show how the thing works: the route it sits on, what it connects to, and what stops working if it is gone. A box with its name on it is not enough.

Include only the parts that your point depends on, such as the boundary a call crosses, the step a change adds, or the place where data moves. Leave everything else out.

Match the amount of detail to the decision. A small question needs a few nodes. A larger change needs every participant and the order in which they act. Do not strip a figure bare so that it looks clean, and do not draw the map of the whole system.

When you compare alternatives, draw the difference. Put them side by side or as before and after, and show the connection that each one adds or removes, so that the reader can point at the choice. A separate box for each option, with no link to the rest of the system, is not a comparison.

### Label every connection

Give every line and arrow a short verb or condition that says what it does, for example "sends token", "on timeout", or "writes row". A line with no label tells the reader nothing specific.

Add a key only when one visual code repeats across the figure, for example dashed lines for every background call, or a doubled line for every replicated path. In all other cases, put the label on the mark itself.

### Build it as inline SVG

Write the `<svg>` by hand inside the page. Use only the native shapes: `rect`, `circle`, `line`, `polyline`, `path`, and `<text>`. Do not load a drawing library, do not draw with code that runs in the page, and do not link an external image file.

- **Size.** Set `viewBox="0 0 W H"` and choose W and H to fit what you draw; there is no standard size. Give the SVG `max-width: 100%; height: auto` so that it scales with the page.
- **Direction.** Lay out sequences and flows from left to right. Stack layers from top to bottom.
- **Color.** Draw strokes, labels, and arrowheads in `currentColor`, so that they follow the page text color in both themes. Use at most one literal hue, and keep it for the one element that matters, such as the recommended option or the step under discussion. Make sure that it is easy to read on a light background and on a dark background.
- **Arrowheads.** Define a `<marker>` in `<defs>` and attach it with `marker-end="url(#arrow)"`, with the id inside the same fragment, or draw a small `<polygon>` at the end of the line. Never use an image for an arrowhead.
- **Text.** Make labels about 11 to 13px at the size the reader sees them, and position them with `text-anchor`. Keep each label to one to three words, and put a longer explanation in the caption. Every label fits inside its shape and inside the drawing in every state that the page can show, not only the default state.
- **Phone width.** A scaled-down wide drawing makes its labels too small. When the figure would fall below readable label size at phone width, reflow or redraw it to fit the column, for example a left-to-right flow that becomes top-to-bottom. Use a sideways-scrolling box only as a last resort.
- **Alignment.** Put elements on a grid, with shared baselines and equal gaps. Offsets nudged by hand into uneven positions look careless.
- **Fill.** Give every shape you draw an explicit `fill`, also `fill="none"`.
- **Caption.** Wrap the SVG in a `<figure>` with a `<figcaption>` that states the one point the figure makes. Make one point per figure. If you have two points, draw two figures.
- **Accessibility.** Write `<svg role="img" aria-label="...">`, and put the same point in the label as in the caption.
- **Forbidden inside the SVG.** No `<script>`, `<style>`, or `<foreignObject>`.
- **References.** When you use a gradient, a pattern, or `<use>`, point it at an id in the same fragment with `href="#id"`.

If the path data gets long and decorative, you are trying to imitate a graphics tool. Make the drawing simpler.

A minimal shape to start from:

```html
<figure>
  <svg viewBox="0 0 360 80" role="img" aria-label="Checkout writes each paid order to the orders table" style="max-width: 100%; height: auto">
    <defs>
      <marker id="arrow" viewBox="0 0 8 8" refX="8" refY="4" markerWidth="8" markerHeight="8" orient="auto">
        <path d="M0 0 L8 4 L0 8 z" fill="currentColor" />
      </marker>
    </defs>
    <rect x="10" y="20" width="90" height="40" rx="6" fill="none" stroke="currentColor" />
    <text x="55" y="44" text-anchor="middle" font-size="12" fill="currentColor">Checkout</text>
    <rect x="260" y="20" width="90" height="40" rx="6" fill="none" stroke="currentColor" />
    <text x="305" y="44" text-anchor="middle" font-size="12" fill="currentColor">Orders table</text>
    <line x1="100" y1="40" x2="258" y2="40" stroke="currentColor" marker-end="url(#arrow)" />
    <text x="180" y="34" text-anchor="middle" font-size="12" fill="currentColor">writes row</text>
  </svg>
  <figcaption>Checkout writes each paid order to the orders table.</figcaption>
</figure>
```

## 7. Charts and data pages

Use this section when the page shows numbers. Work in this order: first decide what the chart must show, then choose its form, marks, and layout, and only then choose colors. Color is the last decision, not the first.

### Start from the question the data answers

Before you draw, say in one sentence what the reader must see. Each kind of answer has its own form:

- How large values are, or how they compare: bars or columns.
- Which item is which: separate series or categories that the reader can tell apart.
- Whether values are above or below a midpoint (profit and loss around zero, a score around a target): a chart with a clear midpoint.
- How something changes over time: a line or an area over a time axis.
- One key figure ("Active users this week: 48,210"): this does not always need a chart. A large number in a stat tile is a correct answer.

Never put two y-scales on one chart. This is the most frequent chart error. When you must show two measures with different scales, such as order count and average order value, use two charts, small multiples, or one chart where you index both measures to a common base (both start at 100 in January).

When the chart is built, compare it with the known chart errors, such as the two-scale error. If the chart matches one, change the chart.

### Geometry and labels

- Use one scale to position the marks, the ticks, and the labels.
- Every label names a value that the chart really reaches. If the data stops at 840, do not label an axis tick 1,000.
- Take chart text colors from the theme tokens, so that they are readable in both themes.
- Marks, labels, and edges do not overlap each other, and they stay inside the drawing area. Make the SVG `viewBox` large enough for the outermost labels, and give every shape you draw an explicit `fill`.
- At narrow widths, show fewer axis ticks and shorter tick labels so that they never collide, and keep the chart readable in the column rather than hidden in a sideways-scrolling box.

### Give each color one job

A color in a chart does exactly one of these jobs:

- **Identity (categorical):** which series or category a mark belongs to.
- **Magnitude (sequential):** how much, from less to more.
- **Direction (diverging):** which side of a midpoint a value is on, and how far.
- **State (status):** good, warning, serious, or critical.

Rules for each job:

- **Categorical.** Take hues from one fixed order and assign them in that order. Do not cycle back to the start of the list, and do not generate more hues. If there are more series than hues, merge the smallest series into one "Other" series, split the chart into small multiples, or add a second encoding such as shape or texture. Never invent a new hue.
- **Color follows the entity.** A series keeps its color when its rank or position changes. If the reader filters out two of six regions, the four that stay keep their colors.
- **Sequential.** One hue, from light to dark.
- **Diverging.** Two hues, with a neutral gray at the midpoint. Do not put a hue at the midpoint. Never use a rainbow scale.
- **Status.** Good, warning, serious, and critical colors are reserved. Do not use them for an ordinary series. Always show a status color together with an icon and a text label.
- **Text.** Values, axis labels, and legend text use the normal text colors of the page, never the series color. To connect text to a series, put a colored swatch or mark next to the text.

### Check the palette with numbers, not by eye

You can measure palette quality, so measure it. For each palette, and for each surface it sits on, compute:

- the lightness of each color, which must stay within a band;
- the chroma of each color, which must be above a minimum;
- how far apart adjacent pairs are for readers with a color-vision deficiency (CVD);
- how far apart adjacent pairs are for readers with normal vision;
- the contrast of each color against the surface.

Measure distances in OKLab and multiply them by 100. Then apply these limits:

| Check | Pass | Conditional | Fail |
|---|---|---|---|
| CVD distance of an adjacent pair | 8 or more | 6 to 8, only if a second encoding (a label, a shape, or a texture) also tells the pair apart | below 6, or 6 to 8 with no second encoding |
| Normal-vision distance of an adjacent pair | 15 or more | none | below 15, and a second encoding does not fix it |

When a normal-vision distance is below 15, move one color of that pair to a different step. If every pair must stay apart and you cannot get there, show fewer series or split the chart into facets.

A low-contrast warning is not optional. When you get one, add visible labels or a table view of the data.

Fix every failure before you continue. Check the dark surface as a separate case; a pass on the light surface does not prove the dark one. The computed checks tell you nothing about layout, which section 8 covers.

### Draw quiet marks

- Keep marks thin. Grid lines and axes are quiet and stay behind the data.
- Give the data end of each bar or column a 4px rounded corner. The end on the baseline stays flat.
- Draw lines at 2px. Make point markers 8px or larger.
- Between adjacent filled marks, such as the segments of a stacked bar or two bars side by side, leave a 2px gap in the surface color. Around marks that overlap, such as dots in a dense scatter, draw a 2px ring in the surface color.
- Put a label directly on the chart only where it helps the reader, for example at the end of each line. Never print a number on every point.

### Legends

- **One series:** no legend box. The chart title names the series, for example "Weekly sign-ups".
- **Two or more series:** always a legend.
- **Four or fewer series:** the legend, and also a direct label on each series, so the reader never has to identify a series by color alone.
- **Exception:** a tall stacked bar keeps its legend and does not put name labels on its segments.

### Make charts respond to pointer, touch, and keyboard

A chart on a web page is interactive by default:

- Line and area charts get a crosshair that follows the pointer, with a tooltip for the values at that point.
- Bars, dots, and cells each get a tooltip when the pointer is on them.
- Make each hover target larger than the visible mark, so a thin bar or a small dot is easy to hit. A hover highlight never hides the mark or label under the pointer.
- A reader who uses the keyboard reaches the same values. Give the plot `tabindex="0"` and an `aria-label`, move the crosshair or the selected bar with the arrow keys, and show the focused value in the same readout. A tap does what a hover does.
- Only a bare stat tile, with no plot, has no hover layer.

### Overlays never hide what they explain

A tooltip, a marker, or a callout exists to explain the chart, so it never covers the chart's title, the label of a turning point, the value that the reader looks at, or the neighboring bars that the reader compares with it. Place a tooltip on the side away from the marks it explains, flip it when it would leave the plot, and keep it inside the figure. On a phone, a finger covers a floating tooltip, so show the readout as a fixed line above or below the plot.

Place labels for the extremes, not for the default state. A label that sits well at the sample values can collide with another label when the reader drags an input to its end, for example two line-end labels that meet when the lines converge. Move or drop the lower-priority label when two would touch.

Put filters, such as a date range or a choice of region, in one row above the charts.

### Access, dark mode, and print

- Give a table view of the data that the chart shows.
- Design dark mode. Do not invert the light colors. Choose dark-mode steps from the same color scales, and check them with the computed checks against the dark surface.
- Give a texture fill for readers with a color-vision deficiency, for print, and for forced-colors mode: one directional hatch at 45 and 135 degrees.

### Use the project's design system

When the project has a design system, take the color scales, the categorical order, the sequential, diverging, and status colors, the texture fill, and the chart surfaces from it. For each slot, take the nearest step that passes the computed checks, and keep status colors on steps apart from the categorical ones. The method above does not change.

Build each part of the chart (axes, legend, tooltip, filters, and table) in plain HTML and SVG.

## 8. Check, publish, and revise

### Check every state, fix once, publish

The person is waiting for the link, so the check has a fixed scope. But a page that the reader operates is wrong in the states that nobody opened, not in the first view: a sentence that keeps an old value, a step that contradicts the scenario, a tooltip over a title, labels that meet when an input reaches its end. Those states are where checking pays.

If you have a way to render the page:

1. **Look at the first view** at a desktop width (1280 by 800) and a phone width (390 by 844), in a light theme and a dark theme. Find:
   - content that overflows its box or the screen, and labels that collide or are cut off;
   - colors that stay the same when the theme changes, including mock screens;
   - elements that should be hidden but show, because a component's own `display` rule beats `hidden`;
   - resources that fail to load because they are blocked;
   - console errors, which include a script that does not parse;
   - a first view without the main control and its result, or a column with a hole in it.
2. **Walk the interaction plan.** Open each scenario, each step, and each view once, and move each input to its lowest and its highest value. Do it at both widths. In each state, read the page as the reader would:
   - every sentence that names a value or describes what happens matches this state, and the change sentence states the difference from the state before;
   - no tooltip, marker, or label covers a title, a label, or a value, and no two labels touch;
   - figures fit the phone column, and on a phone the result is still in view;
   - each chart answers the arrow keys.
3. **Check one number by hand.** When the page computes money, dates, scores, or rates, run its pure function once on a sample input and compare the result with your own calculation.
4. **Fix everything in one round,** then open again only the states that your fixes touched. Then publish.

A script may drive the states and save a screenshot of each, but you read every screenshot yourself. A small probe that runs in each state finds collisions that the eye misses. Give HTML labels that sit on a figure a `data-label` attribute so that it sees them too:

```js
const boxes = [...document.querySelectorAll("svg text, [data-label]")]
  .filter((el) => el.checkVisibility({ opacityProperty: true, visibilityProperty: true }))
  .map((el) => [el.textContent.trim(), el.getBoundingClientRect()])
  .filter(([, r]) => r.width > 0);
const slack = 2; // stacked lines of one label share a pixel or two
const touching = [];
boxes.forEach(([a, ra], i) => boxes.slice(i + 1).forEach(([b, rb]) => {
  const w = Math.min(ra.right, rb.right) - Math.max(ra.left, rb.left);
  const h = Math.min(ra.bottom, rb.bottom) - Math.max(ra.top, rb.top);
  if (w > slack && h > slack) touching.push([a, b]);
}));
({ touching, pageTooWide: document.documentElement.scrollWidth > innerWidth });
```

If you have no way to render the page, run each scenario through the state and text functions in a script, read the sentences that they produce, and do one syntax check of the script.

Do not loop beyond step 4. More polish happens on the live page, when the person asks for it.

### When the person reports a defect

Sometimes the person tells you about something they can see is wrong: a table column cut off at the right edge, gray text that cannot be read on its background, a button that does nothing when pressed. Fix that defect. If you have a way to render, look one more time at most. Then publish the update one time.

### Viewers who have the page open already

When you update a page, viewers who already have it open get the new version without help. The update arrives at a quiet moment and keeps their state where it can. An ordinary page needs nothing from you for this.

Some pages hold state that a viewer would lose on a reload, such as a game in progress or a long form half filled in. For those pages, register a snapshot of that state with `window.claude?.hot?.snapshot(...)`, and start the page with this code:

```js
const hot = window.claude?.hot;
if (hot?.ready) hot.ready(start);
else start(hot?.data ?? {});
```

Here `start` is your page's own boot function, and it receives the saved state.

The viewer provides `hot` by itself; you never ask for it with `claude.use()`. It is missing when the page runs anywhere else, so always reach it through `?.`.
