import { describe, expect, it } from "bun:test";
import { crop, differences } from "../../../../../src/orchestration/modules/bash/definitions/skills/agent-browser/scripts/side-by-side.js";

const element = (x: number, y: number, width: number, height: number, styles: { [property: string]: string } = {}) => ({ box: { x, y, width, height }, styles });

describe("side-by-side picture of the browser skill", () => {
  it("compares a page at 75% browser zoom with one at 100% in drawn pixels", () => {
    const zoomed = element(400, 200, 160, 40, { "font-size": "16px", "padding-left": "8px", width: "160px", "padding-inline-start": "8px" });
    const plain = element(300, 150, 120, 32, { "font-size": "12px", "padding-left": "10px", width: "120px", "padding-inline-start": "10px" });
    expect(differences(zoomed, plain, [0.75, 1])).toEqual(["  size: 120x30 | 120x32", "  position: 300,150 | 300,150", "  padding-left: 6px | 10px"]);
  });

  it("states a different text color once, without the properties that follow it", () => {
    const left = element(0, 0, 10, 10, { color: "red", "caret-color": "red", "background-color": "white" });
    const right = element(0, 0, 10, 10, { color: "blue", "caret-color": "blue", "background-color": "black" });
    expect(differences(left, right, [1, 1]).slice(2)).toEqual(["  color: red | blue", "  background-color: white | black"]);
  });

  it("shows the area around all elements, cut at the window, and refuses elements outside it", () => {
    const page = { label: "ours", screen: { width: 1440, height: 900 }, scale: 0.75 };
    expect(crop({ ...page, elements: [element(8, 100, 40, 20), element(100, 200, 200, 80)] }, 24)).toEqual({ x: 0, y: 51, width: 249, height: 183 });
    expect(crop({ ...page, elements: [] }, 24)).toEqual({ x: 0, y: 0, width: 1440, height: 900 });
    expect(() => crop({ ...page, elements: [element(0, 5000, 10, 10)] }, 24)).toThrow("outside the window");
  });
});