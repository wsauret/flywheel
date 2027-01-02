/** Runs steps in two agent-browser sessions at the same time, puts both pages in one picture at the same drawn size,
 *  and prints how the named elements differ. Reads one JSON request on stdin (`SideRequest`, described in
 *  `references/two-pages.md`), writes the picture to `out`, and exits 1 with the reason when a step fails.
 *
 *  It drives the installed `agent-browser` only through its command line, and it runs from a copy outside the
 *  package, so it imports nothing but the runtime. */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

type Step = readonly string[];
interface Styles { readonly [property: string]: string }
interface Box { readonly x: number; readonly y: number; readonly width: number; readonly height: number }

/** What one side does. The top level of a request gives each value that both sides share. */
interface Side {
  readonly session: string;
  readonly label?: string;
  /** Width, height and device scale factor, which each run sets, so that both pages are drawn on the same screen. */
  readonly viewport?: readonly [width: number, height: number, scale: number];
  /** Commands as `agent-browser batch` reads them. */
  readonly steps?: readonly Step[];
  /** Selectors or refs. The picture shows the area that holds all of them, and each is compared with its counterpart. */
  readonly elements?: readonly string[];
}

interface SideRequest extends Omit<Side, "session" | "label"> {
  readonly left: Side;
  readonly right: Side;
  readonly out: string;
  readonly pad?: number;
  readonly zoom?: number;
}

export interface Element { readonly box: Box; readonly styles: Styles }

/** One page after its steps. `scale` is drawn pixels for each CSS pixel, which a browser zoom changes. */
interface Page {
  readonly label: string;
  readonly image: string;
  readonly screen: { readonly width: number; readonly height: number };
  readonly scale: number;
  readonly elements: readonly Element[];
}

/** The answer of one command. Only the command that a member belongs to fills it: a box, `styles`, or the `result` of an eval. */
interface Answer extends Box { readonly styles: Styles; readonly result: number }
interface BatchRow { readonly success: boolean; readonly error: string | null; readonly result: Answer | null }

async function batch(session: string, steps: readonly Step[], flags: readonly string[] = []): Promise<readonly Answer[]> {
  const cli = Bun.spawn(["agent-browser", "--session", session, ...flags, "batch", "--bail", "--json", "--omit-command"], {
    stdin: new Blob([JSON.stringify(steps)]), stdout: "pipe", stderr: "pipe", windowsHide: true,
  });
  const [stdout, stderr] = await Promise.all([new Response(cli.stdout).text(), new Response(cli.stderr).text(), cli.exited]);
  let rows: readonly BatchRow[];
  try {
    rows = JSON.parse(stdout);
  } catch (error) {
    throw new Error(`${session}: ${stderr.trim() || stdout.trim() || "agent-browser gave no answer"}`, { cause: error });
  }
  if (!Array.isArray(rows)) throw new TypeError(`${session}: ${stdout.trim()}`);
  return rows.map(({ success, error, result }, index) => {
    if (!success || result === null) throw new Error(`${session}: ${JSON.stringify(steps[index])}: ${error}`);
    return result;
  });
}

async function visit(side: Side, image: string): Promise<Page> {
  const { session, label = session, viewport: [width, height, density] = [1440, 900, 2], steps = [], elements = [] } = side;
  const measured = elements.flatMap((element) => [["get", "box", element], ["get", "styles", element]]);
  const before = [["set", "viewport", `${width}`, `${height}`, `${density}`], ...steps];
  // The picture comes first, so that it shows the state that the steps left.
  const rows = await batch(session, [...before, ["screenshot", image], ["eval", "innerWidth"], ...measured]);
  const [page, ...answers] = rows.slice(before.length + 1);
  if (page === undefined) throw new Error(`${session}: the page did not state its width`);
  return {
    label, image, screen: { width, height }, scale: width / page.result,
    elements: elements.flatMap((_, index) => {
      const [box, look] = answers.slice(2 * index);
      return box && look ? [{ box, styles: look.styles }] : [];
    }),
  };
}

const round = (value: number): number => Math.round(value * 100) / 100;

/** The part of the screen, in drawn pixels, that holds every element of a page with `pad` around it. */
export function crop({ screen, scale, elements, label }: Omit<Page, "image">, pad: number): Box {
  if (elements.length === 0) return { x: 0, y: 0, ...screen };
  const boxes = elements.map(({ box }) => box);
  const x = Math.max(0, Math.min(...boxes.map((box) => box.x)) * scale - pad);
  const y = Math.max(0, Math.min(...boxes.map((box) => box.y)) * scale - pad);
  const width = Math.min(screen.width, Math.max(...boxes.map((box) => box.x + box.width)) * scale + pad) - x;
  const height = Math.min(screen.height, Math.max(...boxes.map((box) => box.y + box.height)) * scale + pad) - y;
  if (width <= 0 || height <= 0) throw new Error(`${label}: the elements are outside the window. Add a scrollintoview step.`);
  return { x, y, width, height };
}

/** Prefixed and flow-relative names repeat a property, the box states the others, and a column rule has a width
 *  even when nothing draws it. */
const REPEATED = /^-webkit-|-rule-|inline|block|^border-(?:start|end)-|^(?:width|height|top|right|bottom|left|perspective-origin|transform-origin)$/;

function drawnStyles({ styles }: Element, scale: number): Map<string, string> {
  return new Map(Object.entries(styles).filter(([name]) => !REPEATED.test(name))
    .map(([name, value]) => [name, value.replace(/-?[\d.]+(?=px)/g, (length) => `${round(Number(length) * scale)}`)]));
}

/** The lines that state how an element differs from its counterpart, in drawn pixels. A property that only follows
 *  the text color on both sides is left out. */
export function differences(left: Element, right: Element, scales: readonly [number, number]): string[] {
  const size = ({ box }: Element, scale: number): string => `${round(box.width * scale)}x${round(box.height * scale)}`;
  const place = ({ box }: Element, scale: number): string => `${round(box.x * scale)},${round(box.y * scale)}`;
  const [a, b] = [drawnStyles(left, scales[0]), drawnStyles(right, scales[1])];
  const lines = [
    `  size: ${size(left, scales[0])} | ${size(right, scales[1])}`,
    `  position: ${place(left, scales[0])} | ${place(right, scales[1])}`,
  ];
  for (const name of new Set([...a.keys(), ...b.keys()])) {
    const [one, other] = [a.get(name), b.get(name)];
    if (one === other || (name !== "color" && one === a.get("color") && other === b.get("color"))) continue;
    lines.push(`  ${name}: ${one} | ${other}`);
  }
  return lines;
}

async function draw(session: string, pages: readonly [Page, Page], out: string, pad: number, zoom: number, folder: string): Promise<void> {
  const [margin, title] = [8, 24];
  const areas = pages.map((page) => ({ page, area: crop(page, pad) }));
  const figures = areas.map(({ page, area }) => {
    const image = `position:absolute;width:${page.screen.width * zoom}px;left:${-area.x * zoom}px;top:${-area.y * zoom}px`;
    return `<div><p>${Bun.escapeHTML(page.label)}</p><div style="position:relative;overflow:hidden;width:${area.width * zoom}px;height:${area.height * zoom}px"><img style="${image}" src="${pathToFileURL(page.image).href}"></div></div>`;
  });
  const sheet = join(folder, "sheet.html");
  await writeFile(sheet, `<!doctype html><meta charset="utf-8"><style>body{margin:0;padding:${margin}px;display:flex;gap:${margin}px;background:#777;color:#fff;font:bold 13px sans-serif}p{margin:0;height:${title}px}</style>${figures.join("")}`);
  const width = Math.ceil(areas.reduce((sum, { area }) => sum + area.width * zoom + margin, margin));
  const height = Math.ceil(Math.max(...areas.map(({ area }) => area.height * zoom)) + title + 2 * margin);
  // Its own browser, which ends by itself after a minute without a picture.
  await batch(session, [
    ["set", "viewport", `${width}`, `${height}`, "2"], ["open", pathToFileURL(sheet).href], ["screenshot", out],
  ], ["--idle-timeout", "1m"]);
}

async function main(): Promise<void> {
  const { left, right, out, pad = 24, zoom = 1, ...shared }: SideRequest = await Bun.stdin.json();
  if (!left?.session || !right?.session || !out) throw new Error("The request needs left.session, right.session and out.");
  const sides = [{ ...shared, ...left }, { ...shared, ...right }] as const;
  if (sides[0].elements?.length !== sides[1].elements?.length) throw new Error("Name the same number of elements on both sides.");
  const folder = await mkdtemp(join(tmpdir(), "side-by-side-"));
  try {
    const pages = await Promise.all([visit(sides[0], join(folder, "left.png")), visit(sides[1], join(folder, "right.png"))]);
    const path = resolve(out);
    await draw(`${left.session}-sheet`, pages, path, pad, zoom, folder);
    const [one, other] = pages;
    const report = one.elements.flatMap((element, index) => {
      const counterpart = other.elements[index];
      if (counterpart === undefined) return [];
      return [`${sides[0].elements?.[index]} | ${sides[1].elements?.[index]}`, ...differences(element, counterpart, [one.scale, other.scale])];
    });
    console.log([path, `${one.label} | ${other.label}, in drawn pixels`, ...report].join("\n"));
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  await main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
