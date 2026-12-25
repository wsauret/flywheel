/**
 * The model that an agent picked for a role setting that names no concrete model, such as a role with no saved model
 * or a saved tier. The setting resolves once, and the agent keeps that pair until the person changes the setting
 * (ARCH-RUNTIME-082).
 */

import type { ReasoningEffort } from "../../../../infra/providers/llm/models/models.js";
import { isModelTierReference } from "../../../../protocol/auth/model-tier-reference.js";
import type { ResolvedRole } from "../../../config/roles.js";
import { conversationRolePicks, rolePickSettingKey } from "../../../session/conversation-records/conversation-role-pick.js";
import type { RolePickSetting } from "../../../session/persistence/conversation-role-pick-facts.js";
import type { RequestRoleSelection, RoleHold, RunnableAgentOptions } from "../../types.js";
import type { RuntimeConversation } from "../runtime-conversation.js";

/** What a request and a recorded pick state for a role whose model takes no effort (`ResolvedRole.effort`). */
export const NO_EFFORT = "off" satisfies ReasoningEffort;

/** The owner of the durable facts of `conversation`, or undefined for a conversation that keeps none. */
export function conversationOwner(conversation: RuntimeConversation) {
  return conversation.requestAccounting?.owner ?? (conversation.sessionId ? { kind: "session" as const, sessionId: conversation.sessionId } : undefined);
}

/** The setting that `authored` leaves open, for which the agent picks a model, or undefined when it names one. */
export function openRoleSetting(authored: RequestRoleSelection): RolePickSetting | undefined {
  const setting = authored.setting ?? authored;
  if (setting.model !== undefined && !isModelTierReference(setting.model)) return undefined;
  return {
    roleId: authored.roleId ?? "chat",
    ...(setting.model === undefined ? {} : { model: setting.model }),
    ...(setting.effort === undefined ? {} : { effort: setting.effort }),
    ...(authored.setting?.defaultEffort === undefined ? {} : { defaultEffort: authored.setting.defaultEffort }),
  };
}

/** The pick of the run that `options` describe. It lives beside the agent's conversation, so the agent keeps it across
 *  its runs and a restart. A run that keeps no durable conversation holds it in memory. */
export function runRolePick(options: RunnableAgentOptions, conversation: RuntimeConversation) {
  const hold: RoleHold = options.roleHold ?? {};
  const owner = conversationOwner(conversation);
  const recorded = owner && conversation.aggregateId && options.sessionEventWriter
    ? conversationRolePicks(options.sessionEventReader, options.sessionEventWriter, owner, conversation.aggregateId)
    : undefined;
  return {
    /** The pick that the agent keeps for `setting`, or undefined before it picked. */
    async held(setting: RolePickSetting): Promise<RoleHold["held"]> {
      const key = rolePickSettingKey(setting);
      if (hold.held?.setting === key) return hold.held;
      const pick = await recorded?.read();
      if (pick === undefined || rolePickSettingKey(pick.setting) !== key) return undefined;
      hold.held = { setting: key, model: pick.model, ...(pick.effort === NO_EFFORT ? {} : { effort: pick.effort }) };
      return hold.held;
    },
    async record(setting: RolePickSetting, role: ResolvedRole): Promise<void> {
      hold.held = { setting: rolePickSettingKey(setting), model: role.model, effort: role.effort };
      await recorded?.record({ setting, model: role.model, effort: role.effort ?? NO_EFFORT });
    },
  };
}