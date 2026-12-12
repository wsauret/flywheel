import { expect, test } from "bun:test";
import { simplify } from "./index";

test("keep every protected word", () => {
  expect(simplify("commence, commence!  utilize assistance.", ["commence", "assistance"]))
    .toBe("commence, commence!  use assistance.");
});

test("keep phrases but simplify outside them", () => {
  expect(simplify("utilize assistance; utilize\nassistance. (utilize assistance)", ["utilize assistance"]))
    .toBe("utilize assistance; use\nhelp. (utilize assistance)");
  expect(simplify("utilize assistance")).toBe("use help");
});

test("respect case and whole word boundaries", () => {
  expect(simplify("reutilize assistance, utilize assistance, utilize assistanceful, Utilize assistance", ["utilize assistance"]))
    .toBe("reutilize help, utilize assistance, use assistanceful, Utilize help");
});

test("protect overlapping expressions", () => {
  const terms = ["commence", "commence field assistance", "field assistance now utilize"];
  expect(simplify("commence field assistance now utilize, utilize", terms))
    .toBe("commence field assistance now utilize, use");
});
