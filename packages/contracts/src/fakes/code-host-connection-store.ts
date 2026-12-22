import { CodeHostConnection } from "../entities";
import type { CodeHostConnectionStore } from "../ports";

/** In-memory CodeHostConnectionStore. */
export class InMemoryCodeHostConnectionStore implements CodeHostConnectionStore {
  private connection: CodeHostConnection | null = null;

  async get(): Promise<CodeHostConnection | null> {
    return this.connection ? structuredClone(this.connection) : null;
  }

  async save(connection: CodeHostConnection): Promise<"saved" | "exists"> {
    if (this.connection) return "exists";
    this.connection = CodeHostConnection.parse(connection);
    return "saved";
  }
}
