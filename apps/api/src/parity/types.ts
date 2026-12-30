import type { SettingName } from "../mcp/settings-catalog";

/**
 * One entry of the parity registry (`../parity.ts`, AI-300): a user action and both its sides.
 */
export interface ParityEntry {
  action: string;
  routes: readonly string[];
  tools: readonly string[];
  /** Required when `routes` or `tools` is empty: why this action has only one side. */
  oneSide?: string;
  /** An open ticket that closes a gap in this action, with what is missing. */
  pending?: { ticket: `AI-${number}`; missing: string };
  /** Field-level exceptions the route-and-tool check can't see. */
  note?: string;
  /**
   * The settings the action's routes write, by their `set_setting` name (AI-780): the MCP side is
   * one tool, so parity is checked per setting, not per tool name.
   */
  settings?: readonly SettingName[];
}
