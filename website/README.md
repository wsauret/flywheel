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

Each illustration is an ordinary image in `public/art/`, and `src/scripts/sketch.ts` draws it in pencil and then in watercolor when it scrolls into view. The drawing needs a second file, `<name>.plan.webp`, that says when the pencil and the wash reach each pixel. To add or replace a picture, run the preparation script on the finished artwork, and then place it with `Sketch.astro`, or with `Framed.astro` for a border around a board:

```bash
bun website/scripts/prepare-sketch.ts artwork.png night 1800           # a picture
bun website/scripts/prepare-sketch.ts border.png frame-night-top 1400 top        # a border: run it once for each half
bun website/scripts/prepare-sketch.ts border.png frame-night-bottom 1400 bottom
```

## Deployment

The maintainer deploys the site to Cloudflare. A pull request does not deploy anything, and a contributor does not need a Cloudflare account.
