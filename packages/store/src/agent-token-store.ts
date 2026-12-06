import type { Firestore } from "@google-cloud/firestore";
import { SecretManagerServiceClient } from "@google-cloud/secret-manager";
import {
  AgentTokenSyncState,
  AgentTokenVersion,
  type AgentTokenSource,
  type AgentTokenSyncLedger,
} from "@andy/contracts";

/** Secret Manager secret ID (Terraform `google_secret_manager_secret.claude_code_oauth_token`). */
export const AGENT_TOKEN_SECRET_ID = "claude-code-oauth-token";

/** `collections.config` in `./index`, spelled here: importing the barrel would be a cycle. */
const CONFIG = "config";
/** gRPC NOT_FOUND. */
const NOT_FOUND = 5;

/** The two Secret Manager calls the source needs; a seam so tests run without GCP. */
export interface AgentTokenSecretClient {
  getSecretVersion(req: { name: string }): Promise<[{ name?: string | null; state?: unknown }]>;
  accessSecretVersion(req: {
    name: string;
  }): Promise<[{ payload?: { data?: Uint8Array | string | null } | null }]>;
}

/**
 * AgentTokenSource on Secret Manager (AI-565, ADR-0212). `latestVersion` reads the newest
 * version's metadata only (Secret Version Viewer), so the value is read only when a repo needs
 * writing (Secret Accessor). Andy adds versions by hand; nothing here writes.
 */
export class SecretManagerAgentTokenSource implements AgentTokenSource {
  constructor(
    private readonly projectId: string,
    private readonly client: AgentTokenSecretClient = new SecretManagerServiceClient() as unknown as AgentTokenSecretClient,
    private readonly secretId = AGENT_TOKEN_SECRET_ID,
  ) {}

  private name(version: string) {
    return `projects/${this.projectId}/secrets/${this.secretId}/versions/${version}`;
  }

  async latestVersion(): Promise<AgentTokenVersion | null> {
    try {
      const [meta] = await this.client.getSecretVersion({ name: this.name("latest") });
      // The client answers enum names by default; 1 is ENABLED as a number.
      if (meta.state !== "ENABLED" && meta.state !== 1) return null;
      const number = /\/versions\/([0-9]+)$/.exec(meta.name ?? "")?.[1];
      return number ? AgentTokenVersion.parse(number) : null;
    } catch (err) {
      if ((err as { code?: number }).code === NOT_FOUND) return null;
      throw err;
    }
  }

  async read(version: AgentTokenVersion): Promise<string | null> {
    AgentTokenVersion.parse(version);
    try {
      const [res] = await this.client.accessSecretVersion({ name: this.name(version) });
      const data = res.payload?.data;
      if (!data) return null;
      const value = (typeof data === "string" ? data : Buffer.from(data).toString("utf8")).trim();
      return value || null;
    } catch (err) {
      if ((err as { code?: number }).code === NOT_FOUND) return null;
      throw err;
    }
  }
}

/**
 * AgentTokenSyncLedger on Firestore (AI-565): one document, `config/agentTokenSync`, validated on
 * read and write. Server-only (the rules deny every client access). Holds no token.
 */
export class FirestoreAgentTokenSyncLedger implements AgentTokenSyncLedger {
  constructor(
    private readonly db: Firestore,
    /** Test seam: the emulator suite gives each test its own document. */
    private readonly docId = "agentTokenSync",
  ) {}

  private doc() {
    return this.db.collection(CONFIG).doc(this.docId);
  }

  async get(): Promise<AgentTokenSyncState | null> {
    const data = (await this.doc().get()).data();
    return data ? AgentTokenSyncState.parse(data) : null;
  }

  async put(state: AgentTokenSyncState): Promise<void> {
    await this.doc().set(AgentTokenSyncState.parse(state));
  }
}
