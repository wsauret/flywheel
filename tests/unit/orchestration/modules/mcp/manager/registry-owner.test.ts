import { expect, test } from "bun:test";
import { serverBinding } from "../../../../../../src/orchestration/modules/mcp/manager/registry-owner.js";

test("the binding of a server changes with what the server is, and neither with its state nor with a secret value", () => {
  const command = { command: "server", args: ["--root", "/a"], env: { TOKEN: "one" }, enabled: true };
  const same = serverBinding(command);
  expect(serverBinding({ ...command, enabled: false, env: { TOKEN: "two" } })).toBe(same);
  for (const other of [{ ...command, command: "other" }, { ...command, args: ["--root", "/b"] }, { ...command, env: { OTHER: "one" } }]) expect(serverBinding(other)).not.toBe(same);

  const remote = { url: "https://user:secret@example.test/mcp", headers: { authorization: "Bearer one" }, enabled: true };
  expect(serverBinding({ ...remote, url: "https://example.test/mcp", headers: { authorization: "Bearer two" } })).toBe(serverBinding(remote));
  expect(serverBinding({ ...remote, url: "https://example.test/other" })).not.toBe(serverBinding(remote));
});
