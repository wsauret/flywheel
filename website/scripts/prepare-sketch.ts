/**
 * Turn one finished illustration into the two files that the page needs to draw it.
 *
 *   bun website/scripts/prepare-sketch.ts <art.png> <name> <width> [top | bottom]
 *
 * `top` and `bottom` cut one half of a border illustration for `Framed.astro`. The halves overlap and fade into each
 * other, so that they join into one frame around a wide board and stand apart around a tall one.
 *
 * Writes `public/art/<name>.webp`, the picture itself, and `public/art/<name>.plan.webp`, a greyscale image that
 * holds two maps, one above the other. The upper map gives the moment when the pencil reaches each pixel, and the
 * lower map gives the moment when the wash reaches it. Black is the start of the drawing and white is its end.
 * `src/scripts/sketch.ts` reads both files.
 */
import sharp from "sharp";

const [source, name, widthText, half] = process.argv.slice(2);
if (source === undefined || name === undefined || widthText === undefined || !(half === undefined || half === "top" || half === "bottom")) {
  throw new Error("Usage: bun website/scripts/prepare-sketch.ts <art.png> <name> <width> [top | bottom]");
}

const output = new URL("../public/art/", import.meta.url).pathname;

// A fixed seed gives the same drawing order each time the script runs.
let seed = 7;
const random = () => {
  seed = (seed * 1664525 + 1013904223) >>> 0;
  return seed / 2 ** 32;
};

/* The picture. Its paper becomes pure white, so that the page can multiply it onto its own paper. */
const sheet = await sharp(source)
  .resize({ width: Number(widthText) })
  .flatten({ background: "#fff" })
  .raw()
  .toBuffer({ resolveWithObject: true });
const pixels = sheet.data;
const row = sheet.info.width * 3;
// The paper is the most common light tone of each channel. Its grain lies a few steps below that.
const GRAIN = 5;
const paper = [0, 1, 2].map((channel) => {
  const counts = new Array<number>(256).fill(0);
  for (let i = channel; i < pixels.length; i += 3) if (pixels[i]! > 225) counts[pixels[i]!]!++;
  return counts.indexOf(Math.max(...counts)) - GRAIN;
});
const OVERLAP = 0.12;
const cut = Math.round(sheet.info.height * (0.5 + OVERLAP / 2));
const fade = sheet.info.height * OVERLAP;
for (let i = 0; i < pixels.length; i++) {
  const y = Math.floor(i / row);
  const fromCut = half === "top" ? cut - y : half === "bottom" ? y - (sheet.info.height - cut) : fade;
  const ink = Math.max(0, Math.min(1, fromCut / fade));
  pixels[i] = 255 - ink * (255 - Math.min(255, (pixels[i]! * 255) / paper[i % 3]!));
}
const whole = sharp(pixels, { raw: { width: sheet.info.width, height: sheet.info.height, channels: 3 } });
const art = sharp(
  await (half === undefined
    ? whole
    : whole.extract({ left: 0, top: half === "top" ? 0 : sheet.info.height - cut, width: sheet.info.width, height: cut })
  ).png().toBuffer(),
);
await art.clone().webp({ quality: 80, smartSubsample: true }).toFile(`${output}${name}.webp`);

/* The pencil lines: pixels that are darker than their surroundings. */
const planWidth = Math.round(Number(widthText) / 2);
const small = await art.clone().resize({ width: planWidth }).greyscale().raw().toBuffer({ resolveWithObject: true });
const { width, height } = small.info;
const size = width * height;
const soft = await sharp(small.data, { raw: { width, height, channels: 1 } }).blur(3).greyscale().raw().toBuffer();
const line = new Uint8Array(size);
for (let y = 1; y < height - 1; y++) {
  for (let x = 1; x < width - 1; x++) {
    const i = y * width + x;
    line[i] = 1 - small.data[i]! / Math.max(1, soft[i]!) > 0.055 ? 1 : 0;
  }
}

/* Thin the lines to one pixel (Zhang and Suen, 1984). */
const around = [-width, -width + 1, 1, width + 1, width, width - 1, -1, -width - 1];
for (let changed = true; changed; ) {
  changed = false;
  for (const pass of [0, 1]) {
    const erase: number[] = [];
    for (let i = width; i < size - width; i++) {
      if (line[i] === 0) continue;
      const near = around.map((step) => line[i + step] ?? 0);
      const count = near.reduce((sum, value) => sum + value, 0);
      if (count < 2 || count > 6) continue;
      const crossings = near.filter((value, k) => value === 0 && near[(k + 1) % 8] === 1).length;
      if (crossings !== 1) continue;
      const [north, , east, , south, , west] = near as [number, number, number, number, number, number, number];
      const keep = pass === 0 ? north * east * south + east * south * west : north * east * west + north * south * west;
      if (keep === 0) erase.push(i);
    }
    for (const i of erase) line[i] = 0;
    changed ||= erase.length > 0;
  }
}

/* Follow each thin line from one end to the other, as a hand would. */
const strokes: number[][] = [];
const follow = (start: number) => {
  const stroke = [start];
  line[start] = 0;
  for (let at: number | undefined = start; at !== undefined; ) {
    const next: number | undefined = around.map((step) => at! + step).find((i) => line[i] === 1);
    if (next !== undefined) {
      line[next] = 0;
      stroke.push(next);
    }
    at = next;
  }
  if (stroke.length >= 4) strokes.push(stroke);
};
const isEnd = (i: number) => around.filter((step) => line[i + step] === 1).length === 1;
for (let i = width; i < size - width; i++) if (line[i] === 1 && isEnd(i)) follow(i);
for (let i = width; i < size - width; i++) if (line[i] === 1) follow(i);

/* Long contours come first and small marks later. The hand works from the top left to the bottom right, so that on a
   page that scrolls it draws first what comes into view first. */
const longest = Math.max(1, ...strokes.map((stroke) => stroke.length));
const pencil = new Float32Array(size).fill(-1);
const queue: number[] = [];
for (const stroke of strokes) {
  const x = (stroke[0]! % width) / width;
  const detail = 1 - Math.sqrt(stroke.length / longest);
  const y = stroke[0]! / size;
  const start = 0.22 * x + 0.32 * y + 0.26 * detail + 0.12 * random();
  const duration = 0.03 + 0.09 * Math.sqrt(stroke.length / longest);
  stroke.forEach((i, k) => {
    pencil[i] = start + (duration * k) / stroke.length;
    queue.push(i);
  });
}
// Every other pixel takes the time of its nearest stroke, so a line appears at its full width.
for (let head = 0; head < queue.length; head++) {
  const i = queue[head]!;
  for (const next of [i - 1, i + 1, i - width, i + width]) {
    if (next < 0 || next >= size || pencil[next] !== -1) continue;
    pencil[next] = pencil[i]!;
    queue.push(next);
  }
}

/* The wash spreads from wet drops with a ragged front, and dark tones arrive after light ones. */
const noise = async (cells: number) => {
  const columns = cells;
  const rows = Math.max(2, Math.round((cells * height) / width));
  const grid = Buffer.from(Array.from({ length: columns * rows }, () => Math.floor(random() * 256)));
  return sharp(grid, { raw: { width: columns, height: rows, channels: 1 } })
    .resize({ width, height, fit: "fill", kernel: "cubic" })
    .greyscale()
    .raw()
    .toBuffer();
};
const [coarse, medium, fine] = await Promise.all([noise(9), noise(30), noise(110)]);
const tone = await sharp(small.data, { raw: { width, height, channels: 1 } }).blur(9).greyscale().raw().toBuffer();
const drops = Array.from({ length: 16 }, (_, k) => {
  const x = (((k * 0.618) % 1) + 0.04 * random()) * width;
  const y = ((k + random()) / 16) * height;
  // The sky goes on first, then the paint comes down the sheet.
  return { x, y, start: 0.45 * (y / height) + 0.15 * random() };
});
const wash = new Float32Array(size);
for (let y = 0; y < height; y++) {
  for (let x = 0; x < width; x++) {
    const i = y * width + x;
    const ragged = 0.2 * (coarse[i]! / 255 - 0.5) + 0.11 * (medium[i]! / 255 - 0.5) + 0.05 * (fine[i]! / 255 - 0.5);
    let first = Number.POSITIVE_INFINITY;
    for (const drop of drops) first = Math.min(first, drop.start + (1.25 * Math.hypot(x - drop.x, y - drop.y)) / width);
    wash[i] = first + ragged + 0.22 * (1 - tone[i]! / 255);
  }
}

/* Both maps use the full range, so the two halves of the drawing start and end when the page says. */
const levels = (map: Float32Array) => {
  let low = Number.POSITIVE_INFINITY;
  let high = Number.NEGATIVE_INFINITY;
  for (const value of map) {
    low = Math.min(low, value);
    high = Math.max(high, value);
  }
  return Buffer.from(Uint8Array.from(map, (value) => ((value - low) / (high - low)) * 255));
};
await sharp(Buffer.concat([levels(pencil), levels(wash)]), { raw: { width, height: height * 2, channels: 1 } })
  .webp({ quality: 60 })
  .toFile(`${output}${name}.plan.webp`);

console.log(`${name}: ${width * 2} x ${height * 2}, ${strokes.length} strokes`);
