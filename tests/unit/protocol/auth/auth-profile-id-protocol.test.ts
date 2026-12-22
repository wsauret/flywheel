import { expect, test } from "bun:test";
import { Schema } from "effect";
import { FrontendMutationSchema } from "../../../../src/protocol/rpc/runtime-protocol-schemas.js";

test.each([
  [{ type: "auth.profile.select", scope: { kind: "defaults" }, id: "Work" }, { id: "work" }],
  [{ type: "auth.profile.bind_current_project", scope: { kind: "defaults" }, id: "Work" }, { id: "work" }],
  [{ type: "auth.profile.rename", scope: { kind: "defaults" }, id: "Work", displayName: "Day Job" }, { id: "work", displayName: "Day Job" }],
  [{ type: "auth.profile.delete", scope: { kind: "defaults" }, id: "Work", successorId: "Personal" }, { id: "work", successorId: "personal" }],
  [{ type: "auth.account.disconnect", providerId: "Acme", profileId: "Work" }, { providerId: "Acme", profileId: "work" }],
  [{ type: "config.reset", profileId: "Work" }, { profileId: "work" }],
])("a client's %p names the profile by its lowercase id", (sent, received) => {
  expect(Schema.decodeUnknownSync(FrontendMutationSchema)(sent)).toMatchObject(received);
});
