import { describe, expect, it } from "bun:test";
import { createStatusLine } from "../../../scripts/status-line.js";
import { sanitizeTerminalOutput } from "../../../src/infra/substrate/output/control-characters.js";

describe("status line", () => {
  it("keeps printed lines above one status that redraws, and leaves none after it is cleared", () => {
    let written = "";
    const status = createStatusLine((text) => { written += text; }, () => undefined);
    status.show("1/3 done");
    status.show("2/3 done");
    status.print("cell b failed");
    expect(sanitizeTerminalOutput(written)).toBe("cell b failed\n2/3 done");
    status.clear();
    status.print("all done");
    expect(sanitizeTerminalOutput(written)).toBe("cell b failed\nall done\n");
  });

  it("cuts a status that would wrap, and never a printed line", () => {
    let written = "";
    const status = createStatusLine((text) => { written += text; }, () => 6);
    status.show("123456789");
    expect(sanitizeTerminalOutput(written)).toBe("12345");
    status.clear();
    status.print("123456789");
    expect(sanitizeTerminalOutput(written)).toBe("123456789\n");
  });
});
