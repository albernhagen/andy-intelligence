import type { ParityEntry } from "./types";

/**
 * Actions with only one side on purpose, each with its `oneSide` reason. A web-only one also goes
 * on `WEB_ONLY_ALLOWED` in `parity.ts`. Part of the parity registry (`../parity.ts`, AI-300).
 */

export const ONE_SIDE_PARITY: readonly ParityEntry[] = [
  {
    action: "OAuth consent",
    routes: ["POST /api/oauth/approve"],
    tools: [],
    oneSide: "The browser half of MCP sign-in.",
  },
  {
    action: "Phone notifications on this device (AI-792)",
    routes: [
      "GET /api/push",
      "POST /api/push/subscribe",
      "POST /api/push/unsubscribe",
      "POST /api/push/test",
    ],
    tools: [],
    oneSide:
      "Needs the device's browser: its permission prompt and push subscription; the test push goes to that device.",
  },
  {
    action: "GitHub App setup",
    routes: ["GET /api/github", "GET /api/github/manifest", "POST /api/github/connect"],
    tools: [],
    oneSide: "GitHub's manifest flow needs a browser.",
  },
  {
    action: "Reserve an ADR number for a ticket (AI-384)",
    routes: [],
    tools: ["reserve_adr_number"],
    oneSide: "Only sessions write ADRs; the web has nothing to number.",
  },
];
