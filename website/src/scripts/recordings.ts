/* Plays each recorded clip while it is in view, and switches the theme of the themed screen.
   Before this script, and whenever a download fails, each screen keeps the still picture that the server drew. */
import { type Recording, rowHtml, rowsAt } from "./terminal.ts";

const HOLD_MS = 3500;
const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
/* The stylesheet shows the narrow recording of a clip up to this width, and the wide one above it. */
const phone = matchMedia("(max-width: 700px)");

const screenOf = (figure: Element) => figure.querySelector<HTMLElement>(phone.matches ? ".terminal.narrow" : ".terminal.wide");

async function load(name: string | undefined): Promise<Recording> {
  const response = await fetch(`/recordings/${name}.json`);
  if (!response.ok) throw new Error(`The recording ${name} did not load: ${response.status}`);
  return response.json();
}

/** Puts one recording on one screen, and touches only the rows that change. */
class Player {
  #frame = -1;
  #lines: number[] = [];

  constructor(readonly screen: HTMLElement, readonly recording: Recording) {}

  showAt(time: number): void {
    const { frames } = this.recording;
    const from = time < (frames[this.#frame]?.[0] ?? 0) ? -1 : this.#frame;
    let next = Math.max(from, 0);
    while ((frames[next + 1]?.[0] ?? Infinity) <= time) next++;
    if (next === this.#frame) return;
    const lines = rowsAt(this.recording, next, from, from === -1 ? [] : this.#lines);
    for (const [index, line] of lines.entries()) {
      const row = this.screen.children[index];
      if (row !== undefined && line !== this.#lines[index]) row.innerHTML = rowHtml(this.recording, line);
    }
    this.#frame = next;
    this.#lines = lines;
  }

  showStill(): void {
    const { frames, still } = this.recording;
    this.showAt(frames[still]?.[0] ?? 0);
  }
}

function playClip(figure: HTMLElement, button: HTMLButtonElement, progress: HTMLElement): void {
  let player: Player | undefined;
  let position = 0;
  let lastTick: number | undefined;
  let wanted = !reducedMotion.matches;
  let visible = false;

  const plays = () => wanted && visible && player !== undefined;

  const tick = (now: number) => {
    if (!plays() || player === undefined) {
      lastTick = undefined;
      return;
    }
    const { duration } = player.recording;
    position += now - (lastTick ?? now);
    lastTick = now;
    if (position > duration + HOLD_MS) position = 0;
    player.showAt(position);
    progress.style.scale = `${Math.min(1, position / duration)} 1`;
    requestAnimationFrame(tick);
  };

  const resume = () => {
    if (plays() && lastTick === undefined) requestAnimationFrame(tick);
  };

  const prepare = async () => {
    const screen = screenOf(figure);
    if (screen === null || player?.screen === screen) return;
    try {
      const recording = await load(screen.dataset["recording"]);
      if (screen === screenOf(figure)) player = new Player(screen, recording);
      resume();
    } catch {
      want(false);
    }
  };

  const want = (next: boolean) => {
    wanted = next;
    button.textContent = wanted ? "Pause" : "Play";
  };

  want(wanted);
  button.hidden = false;
  button.addEventListener("click", () => {
    want(!wanted);
    void prepare();
    resume();
  });
  reducedMotion.addEventListener("change", () => {
    if (!reducedMotion.matches) return;
    want(false);
    player?.showStill();
    position = 0;
    progress.style.scale = "";
  });
  phone.addEventListener("change", () => {
    player = undefined;
    if (wanted) void prepare();
  });
  new IntersectionObserver((entries, observer) => {
    if (!wanted || !entries.some(({ isIntersecting }) => isIntersecting)) return;
    observer.disconnect();
    void prepare();
  }, { rootMargin: "600px" }).observe(figure);
  new IntersectionObserver((entries) => {
    visible = entries.at(-1)?.isIntersecting ?? false;
    resume();
  }, { threshold: 0.35 }).observe(figure);
}

for (const figure of document.querySelectorAll<HTMLElement>(".recording.plays")) {
  const button = figure.querySelector("button");
  const progress = figure.querySelector<HTMLElement>(".recording-progress");
  if (button !== null && progress !== null) playClip(figure, button, progress);
}

for (const picker of document.querySelectorAll<HTMLElement>(".theme-picker")) {
  const buttons = [...picker.querySelectorAll<HTMLButtonElement>("button")];
  let latest: HTMLButtonElement | undefined;
  picker.addEventListener("click", async ({ target }) => {
    const chosen = target instanceof Element ? target.closest("button") : null;
    if (chosen === null) return;
    latest = chosen;
    try {
      const recordings = await Promise.all([...picker.querySelectorAll<HTMLElement>(".terminal")].map(async (screen) =>
        ({ screen, recording: await load(`theme-${chosen.dataset["theme"]}${screen.classList.contains("narrow") ? "-narrow" : ""}`) })));
      if (chosen !== latest) return;
      for (const { screen, recording } of recordings) {
        screen.style.setProperty("--ground", recording.background);
        new Player(screen, recording).showStill();
      }
      for (const button of buttons) button.ariaPressed = String(button === chosen);
    } catch {
      // The screen and the pressed button keep the theme that shows.
    }
  });
}
