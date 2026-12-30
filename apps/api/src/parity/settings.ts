import type { ParityEntry } from "./types";
import { P, T } from "./paths";

/**
 * Settings history, config proposals, Needs-you email and the Tolerance guard. Part of the parity
 * registry (`../parity.ts`, AI-300).
 */

export const SETTINGS_PARITY: readonly ParityEntry[] = [
  {
    action: "Settings changes: list, revert",
    routes: [`GET ${P}/config-changes`, `POST ${P}/config-changes/:changeId/revert`],
    tools: ["list_settings_changes", "revert_settings_change"],
  },
  {
    action: "Config proposals: list, accept, reject, sweep, switch scope (AI-567)",
    routes: [
      "GET /api/config-changes",
      "GET /api/config-changes/:changeId",
      "POST /api/config-changes/decide",
      "POST /api/config-changes/:changeId/accept",
      "POST /api/config-changes/:changeId/reject",
      "POST /api/config-changes/:changeId/scope",
      `POST ${P}/config-proposals/sweep`,
    ],
    tools: [
      "list_config_changes",
      "accept_config_change",
      "reject_config_change",
      "set_config_change_scope",
      "sweep_config_proposals",
    ],
  },
  {
    action: "Needs-you email: configured?, test send",
    routes: ["GET /api/notify/email", "POST /api/notify/email/test"],
    tools: ["set_setting", "test_email"],
    settings: ["emailNotifications"],
    note: "Today's count and the cap are web only; MCP reports whether email is configured and whether the key is invalid.",
  },
  {
    action: "Daily Needs-you digest email: read and change on/off and hour, send now (AI-558)",
    routes: ["PATCH /api/notify/email/digest", "POST /api/notify/email/digest/send"],
    tools: ["set_setting", "send_digest_now"],
    settings: ["dailyDigest"],
    note: "The web reads the settings from GET /api/notify/email (`digest`); set_setting `dailyDigest` with no value reads them.",
  },
  {
    action:
      "Restore a lowered Tolerance (AI-1069): MCP sets the Tolerance back and moves the row's ticket to Done",
    routes: [`POST ${T}/restore-tolerance`],
    tools: ["set_setting", "move_ticket"],
    settings: ["autoBuildMaxSize", "toleranceRisk", "toleranceConfidence"],
  },
  {
    action: "Review the Tolerance guard's outcome limits and accept a recommendation (AI-1250)",
    routes: ["GET /api/tolerance-review", "POST /api/tolerance-review/accept"],
    tools: ["tolerance_review", "accept_tolerance_limit"],
  },
];
