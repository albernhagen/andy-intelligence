import type { BillingType, ProviderKey } from "@andy/contracts";

/**
 * How each provider is billed (ARCHITECTURE §5 Provider). The executor takes the run's
 * credential kind from here (ADR-0050): moving Claude to a capped API key is a change here plus
 * one repo secret, until provider config moves to Firestore with M4: Epics + ticket board.
 */
export const PROVIDER_BILLING: Record<ProviderKey, BillingType> = {
  "claude-sub": "subscription",
  "google-sub": "subscription",
  openrouter: "pay_per_use",
  // AI-260: Claude Code on an API key, held by the spend gate's caps (M10.7).
  "claude-api": "pay_per_use",
};
