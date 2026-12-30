import type { ParityEntry } from "./types";
import { P } from "./paths";

/**
 * Releases: deployments, promote and rollback. Part of the parity registry (`../parity.ts`,
 * AI-300).
 */

export const RELEASE_PARITY: readonly ParityEntry[] = [
  {
    action: "Releases: deployments with their tickets and release notes (AI-183: M6.9)",
    routes: [`GET ${P}/releases`],
    tools: ["list_releases"],
  },
  {
    action: "Promote and rollback, and their requests (AI-199: M6.12)",
    routes: [
      `POST ${P}/releases/promote`,
      `POST ${P}/releases/rollback`,
      `GET ${P}/releases/requests`,
    ],
    tools: ["promote", "rollback", "list_release_requests"],
  },
];
