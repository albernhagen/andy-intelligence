import type { ParityEntry } from "./types";
import { P } from "./paths";

/**
 * Quota, spend and caps, the model catalog and routing. Part of the parity registry
 * (`../parity.ts`, AI-300).
 */

export const SPEND_PARITY: readonly ParityEntry[] = [
  {
    action: "Quota: read, clear idle",
    routes: ["GET /api/quota", "POST /api/quota/clear"],
    tools: ["get_quota", "clear_quota_idle"],
  },
  {
    action: "Spend: caps and spend (project, global, per provider), history, revert",
    routes: [
      `GET ${P}/spend`,
      `GET ${P}/spend/providers`,
      `PUT ${P}/spend-caps`,
      "GET /api/spend-caps",
      "PUT /api/spend-caps",
      "GET /api/spend-caps/changes",
      "POST /api/spend-caps/changes/:changeId/revert",
    ],
    tools: ["get_spend", "set_setting", "list_spend_cap_changes", "revert_spend_cap_change"],
    settings: ["spendCaps", "globalSpendCaps"],
  },
  {
    action: "Model catalog: read (aliases, prices, copied prices), correct a price, history",
    routes: [
      "GET /api/models/catalog",
      "PUT /api/models/catalog/:modelId/price",
      "GET /api/models/catalog/changes",
    ],
    tools: ["get_model_catalog", "confirm_model_price"],
    note: "The change log is web only; MCP get_model_catalog shows the catalog as it stands.",
  },
  {
    action: "Routing: read, edit (global, project), confirm a project's, history, revert",
    routes: [
      "GET /api/routing",
      "PUT /api/routing",
      `PUT ${P}/routing`,
      `POST ${P}/routing/confirm`,
      "GET /api/routing/changes",
      "POST /api/routing/changes/:changeId/revert",
    ],
    tools: [
      "get_routing",
      "set_setting",
      "confirm_routing",
      "list_routing_changes",
      "revert_routing_change",
    ],
    settings: ["tierRoutes", "providerRouting", "groupTier", "sizeTier"],
  },
];
