import { describe, it, expect } from "bun:test";
import { formatDuration, formatElapsed, formatTokens } from "../../../../src/protocol/client/format.js";

describe("formatDuration", () => {
  it("switches from whole milliseconds to tenths at one second", () => {
    expect(formatDuration(0)).toBe("0ms");
    expect(formatDuration(999)).toBe("999ms");
    expect(formatDuration(1000)).toBe("1.0s");
    expect(formatDuration(12_345)).toBe("12.3s");
  });

  it("carries rounded tenths and whole seconds into minutes", () => {
    expect(formatDuration(59_949)).toBe("59.9s");
    expect(formatDuration(59_950)).toBe("1m 0s");
    expect(formatDuration(119_499)).toBe("1m 59s");
    expect(formatDuration(119_500)).toBe("2m 0s");
    expect(formatDuration(125_000)).toBe("2m 5s");
  });

  it("carries into hours while preserving minutes and seconds", () => {
    expect(formatDuration(3_599_499)).toBe("59m 59s");
    expect(formatDuration(3_599_500)).toBe("1h 0m 0s");
    expect(formatDuration(21_821_000)).toBe("6h 3m 41s");
  });
});

describe("formatElapsed", () => {
  it("counts whole seconds, minutes, and hours without rounding up", () => {
    expect(formatElapsed(999)).toBe("0s");
    expect(formatElapsed(59_999)).toBe("59s");
    expect(formatElapsed(60_000)).toBe("1m 0s");
    expect(formatElapsed(3_599_999)).toBe("59m 59s");
    expect(formatElapsed(3_600_000)).toBe("1h 0m 0s");
    expect(formatElapsed(21_821_999)).toBe("6h 3m 41s");
  });
});

describe("formatTokens", () => {
  it("abbreviates token counts without redundant trailing decimals", () => {
    expect(formatTokens(999)).toBe("999");
    expect(formatTokens(270_000)).toBe("270k");
    expect(formatTokens(999_999)).toBe("1000k");
    expect(formatTokens(1_000_000)).toBe("1M");
    expect(formatTokens(1_250_000)).toBe("1.3M");
  });
});

