import { describe, expect, test } from "bun:test";
import { createModuleCatalogSlot } from "../../../src/infra/definitions/module-descriptor.js";

describe("module catalog slot", () => {
  test("loads the installed catalog once and rejects replacement before the first read", () => {
    const slot = createModuleCatalogSlot<string>();
    let loads = 0;
    const catalog = ["shipped", "development"];
    slot.install(() => { loads += 1; return catalog; });
    expect(() => slot.install(() => ["replacement"])).toThrow("already installed");
    expect(loads).toBe(0);
    expect(slot.installed()).toBe(catalog);
    expect(Object.isFrozen(catalog)).toBe(true);
    expect(slot.installed()).toBe(catalog);
    expect(loads).toBe(1);
  });

  test("rejects a late install or publication after an uninitialized read", () => {
    const slot = createModuleCatalogSlot<string>();
    expect(slot.installed()).toBeUndefined();
    expect(() => slot.install(() => ["late"])).toThrow("read before it was installed");
    expect(() => slot.publish(["late"])).toThrow("read before the registry published it");
    expect(slot.installed()).toBeUndefined();
  });
});

describe("shipped catalog bootstrap", () => {
  test("publication preserves the canonical tuple and reads it without an override", () => {
    const slot = createModuleCatalogSlot<string>();
    const shipped = ["shipped"];
    slot.publish(shipped);
    expect(() => slot.publish(["second"])).toThrow("already published");
    expect(slot.installed()).toBe(shipped);
    expect(Object.isFrozen(shipped)).toBe(true);
    expect(() => slot.install(() => ["late"])).toThrow("read before it was installed");
  });

  test("publishing does not evaluate or lock a source override", () => {
    const slot = createModuleCatalogSlot<string>();
    let loads = 0;
    slot.publish(["shipped"]);
    slot.install(() => { loads++; return ["shipped", "development"]; });
    expect(loads).toBe(0);
    expect(slot.installed()).toEqual(["shipped", "development"]);
    expect(slot.installed()).toBe(slot.installed());
    expect(loads).toBe(1);
  });

  test("a lazy source loader may load and publish the registry while resolving", () => {
    const slot = createModuleCatalogSlot<string>();
    const shipped = ["shipped"];
    slot.install(() => { slot.publish(shipped); return [...shipped, "development"]; });
    expect(slot.installed()).toEqual(["shipped", "development"]);
    expect(slot.installed()).toBe(slot.installed());
  });
});
