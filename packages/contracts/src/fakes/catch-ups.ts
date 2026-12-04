import { CatchUpState } from "../entities/catch-ups";
import type { CatchUpLedger } from "../ports/catch-ups";

/** In-memory CatchUpLedger: one state per project, updated synchronously (atomically). */
export class InMemoryCatchUpLedger implements CatchUpLedger {
  private readonly states = new Map<string, CatchUpState>();

  async get(projectId: string): Promise<CatchUpState | null> {
    const state = this.states.get(projectId);
    return state ? structuredClone(state) : null;
  }

  async update<T>(
    projectId: string,
    change: (state: CatchUpState | null) => { state: CatchUpState; result: T },
  ): Promise<T> {
    const current = this.states.get(projectId);
    const { state, result } = change(current ? structuredClone(current) : null);
    this.states.set(projectId, CatchUpState.parse(state));
    return result;
  }
}
