/** A recorded terminal: every distinct row and style once, and for each frame its time and the rows that changed. */
export interface Recording {
  columns: number;
  /** The color behind every cell that names no other. */
  background: string;
  /** Milliseconds until the last frame. A still screen has one frame, at 0. */
  duration: number;
  /** The frame that stands for the recording when it does not play. */
  still: number;
  /** CSS declarations. */
  styles: string[];
  lines: [style: number, text: string][][];
  /** `changes` holds pairs: a row of the screen, then its new entry in `lines`. */
  frames: [time: number, changes: number[]][];
}

/** How long a clip rests on its last frame before it starts again. */
export const HOLD_MS = 3500;

const escape = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/** Braille dots as shapes, because the page font has no braille and fallback fonts differ in width. */
const braille = (character: string) => {
  const bits = (character.codePointAt(0) ?? 0) - 0x2800;
  const dots = [[0, 0], [0, 1], [0, 2], [1, 0], [1, 1], [1, 2], [0, 3], [1, 3]] as const;
  const circles = dots.map(([x, y], bit) => (bits & (1 << bit) ? `<circle cx="${2.9 + x * 3.5}" cy="${4.4 + y * 3.2}" r="1.05"/>` : ""));
  return `<svg class="cell" viewBox="0 0 9.3 18" fill="currentColor">${circles.join("")}</svg>`;
};

const glyphs = (text: string) => text.split(/([⠀-⣿⚙]|█+)/).map((part) =>
  part.startsWith("█") ? `<i class="solid" style="width:calc(var(--cell) * ${part.length})"></i>` :
  part === "⚙" ? `<i class="cell">⚙︎</i>` : /^[⠀-⣿]$/.test(part) ? braille(part) : escape(part)).join("");

export const rowHtml = (recording: Recording, line: number) =>
  (recording.lines[line] ?? []).map(([style, text]) => `<span style="${recording.styles[style]}">${glyphs(text)}</span>`).join("");

/** The rows of one frame, folded from the frame after `from`, or from the start. */
export const rowsAt = (recording: Recording, frame: number, from = -1, before: readonly number[] = []) => {
  const rows = [...before];
  for (const [, changes] of recording.frames.slice(from + 1, frame + 1)) {
    for (let at = 0; at < changes.length; at += 2) rows[changes[at]!] = changes[at + 1]!;
  }
  return rows;
};
