import type { AgentTokenSyncState, AgentTokenVersion } from "../entities/agent-token";

// ── AgentTokenSource ─────────────────────────────────────────────────────────
// The Claude token the control plane holds for managed repos (AI-565, ADR-0212). Andy adds it
// by hand; code only reads it. Callers never log, return or store the value.

export interface AgentTokenSource {
  /** The newest enabled version's number, without reading the value; null when none. */
  latestVersion(): Promise<AgentTokenVersion | null>;
  /** That version's value; null when it is gone or disabled. Read only to write it sealed. */
  read(version: AgentTokenVersion): Promise<string | null>;
}

// ── AgentTokenSyncLedger ─────────────────────────────────────────────────────
// Which stored version was written to which repo, so a token change is written once per repo
// and the setup page can say what is missing without reading the token. One record.

export interface AgentTokenSyncLedger {
  /** The stored record; null before the first sync. */
  get(): Promise<AgentTokenSyncState | null>;
  /** Writes the whole record (one writer: the sync job, one run per instance at a time). */
  put(state: AgentTokenSyncState): Promise<void>;
}
