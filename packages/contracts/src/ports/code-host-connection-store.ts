import type { CodeHostConnection } from "../entities";

// The one connection to our App (ADR-0043). Saved once by the setup flow; read by everything
// that talks to the code host.

export interface CodeHostConnectionStore {
  get(): Promise<CodeHostConnection | null>;
  /** Saves the first connection; "exists" (and nothing written) when one is already saved. */
  save(connection: CodeHostConnection): Promise<"saved" | "exists">;
}
