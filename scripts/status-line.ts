/** One status that redraws in place, for a wait or a run whose current state
 *  replaces the last one. A result that a reader needs later is a printed line. */
export interface StatusLine {
  /** Replaces the status with `text`. */
  show(text: string): void;
  /** Writes a line that stays, above the status. */
  print(line: string): void;
  /** Ends the status, so the next output takes its place. */
  clear(): void;
}

/** Returns to the start of the line and erases it. */
const REDRAW = "\r\x1b[K";

/** Creates a status line on stderr. It redraws on a pipe too, because Flywheel
 *  shows a command's piped output as a terminal does. A terminal erases only
 *  the last row of a wrapped line, so a status is cut to the terminal's width. */
export function createStatusLine(
  write: (text: string) => void = (text) => { process.stderr.write(text); },
  columns: () => number | undefined = () => process.stderr.columns,
): StatusLine {
  let status = "";
  const draw = (): void => {
    const width = columns();
    write(`${REDRAW}${width ? status.slice(0, width - 1) : status}`);
  };
  return {
    show: (text) => {
      status = text;
      draw();
    },
    print: (line) => {
      write(`${REDRAW}${line}\n`);
      if (status !== "") draw();
    },
    clear: () => {
      if (status === "") return;
      status = "";
      draw();
    },
  };
}
