import { AgentTokenSyncState, AgentTokenVersion } from "../entities/agent-token";
import type { AgentTokenSource, AgentTokenSyncLedger } from "../ports/agent-token";

/** In-memory AgentTokenSource: `add` stores a new version, as Andy does in the secret store. */
export class InMemoryAgentTokenSource implements AgentTokenSource {
  private readonly versions: string[] = [];
  /** Versions `read` was asked for, in order (tests check the value is read only to write it). */
  readonly reads: string[] = [];
  /** Test seam: the next calls throw this. */
  failWith: Error | null = null;

  add(value: string): AgentTokenVersion {
    this.versions.push(value);
    return String(this.versions.length);
  }

  async latestVersion(): Promise<AgentTokenVersion | null> {
    if (this.failWith) throw this.failWith;
    return this.versions.length ? String(this.versions.length) : null;
  }

  async read(version: AgentTokenVersion): Promise<string | null> {
    if (this.failWith) throw this.failWith;
    AgentTokenVersion.parse(version);
    this.reads.push(version);
    return this.versions[Number(version) - 1] ?? null;
  }
}

/** In-memory AgentTokenSyncLedger: one validated record. */
export class InMemoryAgentTokenSyncLedger implements AgentTokenSyncLedger {
  private state: AgentTokenSyncState | null = null;

  async get(): Promise<AgentTokenSyncState | null> {
    return this.state ? structuredClone(this.state) : null;
  }

  async put(state: AgentTokenSyncState): Promise<void> {
    this.state = AgentTokenSyncState.parse(structuredClone(state));
  }
}
