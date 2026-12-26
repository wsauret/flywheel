# flywl.sh website

This workspace is the static site at [flywl.sh](https://flywl.sh). It is an [Astro](https://astro.build) project: the pages are in `src/pages/`, the shared layout is in `src/layouts/`, and static files are in `public/`.

Run these commands from the repository root after `bun install --frozen-lockfile`:

```bash
bun run --cwd website dev       # serve the site locally with live reload
bun run --cwd website build     # build the static site into website/dist/
bun run --cwd website test      # build the site, then test the built output
```

The scripts run Astro under Bun, so Node is not necessary. `bun run --cwd website test` is the check for a change to the site. The tests are in `tests/`.

## Pictures

Each illustration is an ordinary image in `public/art/`, and `src/scripts/sketch.ts` draws it in pencil and then in watercolor when it scrolls into view. The drawing needs a second file, `<name>.plan.webp`, that says when the pencil and the wash reach each pixel. To add or replace a picture, run the preparation script on the finished artwork, and then place it with `Sketch.astro`, or with `Framed.astro` for a border around a recorded screen:

```bash
bun website/scripts/prepare-sketch.ts artwork.png night 1800           # a picture
bun website/scripts/prepare-sketch.ts border.png frame-quota-top 1400 top        # a border: run it once for each half
bun website/scripts/prepare-sketch.ts border.png frame-quota-bottom 1400 bottom
```

## Recordings

Every picture of Flywheel on the home page is a capture of the installed client. No picture is drawn by hand. A terminal screen is data in `public/recordings/`: the rows of the terminal with their colors, and for a clip also the time of each change. `Recording.astro` draws the still frame when the site is built, and `src/scripts/recordings.ts` plays the clip in the browser. Each screen has a second recording, `<name>-narrow.json`, that comes from a terminal of phone width. The browser and phone pictures are `public/media/web.webp` and `public/media/phone.webp`.

Make the recordings again when the client changes something that they show, such as the workflow card, a dialog, a theme, or the web client. Do not edit the data by hand. Commit the new files after you look at each of them on the page, in a wide window and in a phone window.

The command runs on macOS and needs `tmux`, `openssl`, and `agent-browser`. Install the client from your checkout first, because the command records the installed build:

```bash
bun run install:local
bun run record:website                  # all screens that spend nothing
bun run record:website usage themes     # only the named screens
```

These screens show an invented account. The client runs in an isolated home and cannot reach the internet, because a local server answers as the model. `scripts/website/shop-story.ts` holds the accounts, the older sessions, and the answers, and `scripts/website/still-scenes.ts` holds the steps and the part of the screen that each picture shows.

The clip at the top of the page, the clip that quits and returns, and the browser and phone pictures come from one run with real models. A new run spends quota or money of the auth profile that you name:

```bash
bun run record:website live --take <folder> --auth-profile <name>   # record a new run, then write its files
bun run record:website live --take <folder>                         # write the files again from the same run
```

The agents of a live run work on your own computer. The command turns the computer tool off, and the shell rules of `scripts/uat/harness.ts` keep the agents from starting or controlling your desktop apps. The films stop when the workflow completes, so they do not show the last answer of the session.

The folder keeps the full films. Do not commit it. A new run needs a folder that holds no take, so that it never replaces the films of an earlier run. When you change how a clip is cut or sped up in `scripts/website/live-scene.ts`, write the files again from the same folder. Then read the texts beside the clips and below them on the page, because they describe what that run shows.

The command does not write a file that shows your user name, your home path, your host name, a sandbox path, a pairing link, or an email address outside `example.com`. It prints what it found. It reads only text, so look at the browser and phone pictures yourself before you commit them.

### Pictures of the repository's README

The README on GitHub shows `public/media/hero.gif`, `usage.webp`, and `recall.webp`. `scripts/website/readme-pictures.ts` draws them with the page of the built site, so do not edit the pictures by hand. The two still screens come from `usage-dark.json` and `recall-dark.json`, which the scenes `usage` and `recall` also record, so that they match the dark clip. Every run of `bun run record:website` that writes recordings ends with this step. Run the step alone after you change how the page draws a terminal:

```bash
bun run record:website readme           # needs only agent-browser; records and spends nothing
```

The clip starts at its still frame, because some readers show only the first frame of an animated picture. Look at the three pictures on a light and on a dark GitHub page before you commit them.

The README loads its pictures from flywl.sh, because GitHub's file server answered many requests for the repository's pictures with an error on 2026-12-25, and pictures from another site go through GitHub's image proxy, which did not. So a new picture shows there only after the site is deployed. Deploy the site before you push a README that names a new file.

### Picture of the VS Code extension

`bun run record:website vscode` takes `public/media/vscode.webp` for `vscode/README.md`: it packages the extension of your checkout and opens it in a window of the VS Code in `/Applications`, with a profile of its own and the same invented account, and it spends nothing.

## Deployment

The maintainer deploys the site to Cloudflare. A pull request does not deploy anything, and a contributor does not need a Cloudflare account.
