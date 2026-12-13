import type { ModelConfigDeps } from "./model-assignment-types.js";
import type { ResolvedRoles } from "../roles.js";
import { resolveRoles, resolveRolesForProfile, type RoleResolutionOptions } from "./role-resolution.js";
import type { FlywheelConfig } from "../schema/schema.js";
import type { ModelAssignmentExpected, ModelAssignmentPatch, ModelSelectionSlot } from "../../../protocol/auth/model-assignment-protocol-types.js";
import { updateModelAssignments } from "../writer.js";
import { supportsAdaptiveEffort } from "../../../infra/providers/llm/models/model-compat.js";

/** Writes one role of the active profile when its file entry still equals `expected`; otherwise it writes nothing and
 *  throws `ConfigStaleWriteError`. */
export async function saveModelAssignment(
  slot: ModelSelectionSlot,
  patch: ModelAssignmentPatch,
  expected: ModelAssignmentExpected,
  deps: ModelConfigDeps & { readonly authProfileId: () => string },
): Promise<void> {
  updateModelAssignments({
    mutations: [{ slot, patch, expected }],
  }, { userDataRoot: deps.userDataRoot, configPath: deps.configPath, authProfileId: deps.authProfileId });
}

/** What resolving the current roles reads: the config source, the account root
 *  tier resolution derives from, and the listing to check models against. No
 *  credential is read here, so no key resolver is needed. */
type CurrentRoleResolutionDeps = Pick<ModelConfigDeps, "userDataRoot" | "availableModels" | "modelInfos" | "modelsClient" | "selectedModelRoutes"> & { readonly authProfileId?: () => string } & (
  | { readonly config: Pick<FlywheelConfig, "profiles">; readonly profileRoles?: never }
  | { readonly config?: never; readonly profileRoles: FlywheelConfig["profiles"][string]["roles"] }
) & { readonly additionalRoleIds?: Iterable<string> };

export function resolveCurrentRoles(deps: CurrentRoleResolutionDeps): Promise<ResolvedRoles> {
  return deps.config === undefined
    ? resolveRolesForProfile(deps.profileRoles, deps.availableModels, roleResolutionOptions(deps), deps.additionalRoleIds)
    : resolveRoles(deps.config, deps.availableModels, roleResolutionOptions(deps), deps.authProfileId?.(), deps.additionalRoleIds);
}

/** Profile and session previews use the route selected by the same admission as their metadata. */
export function roleResolutionOptions(
  deps: Pick<ModelConfigDeps, "userDataRoot" | "modelInfos" | "roleEnvironment" | "includedModels" | "selectedModelRoutes">,
  modelInfos: RoleResolutionOptions["modelInfos"] = deps.modelInfos,
): RoleResolutionOptions {
  return {
    userDataRoot: deps.userDataRoot, modelInfos, roleEnvironment: deps.roleEnvironment, includedModels: deps.includedModels,
    supportsAdaptive(model) {
      const route = deps.selectedModelRoutes?.get(model);
      return route?.wireModelId !== undefined && supportsAdaptiveEffort(route.providerId, route.wireModelId);
    },
  };
}
