import { DependencyBumpState } from "../entities/dependency-bumps";
import type { DependencyBumpLedger } from "../ports/dependency-bumps";

/** In-memory DependencyBumpLedger: one state per project, updated synchronously (atomically). */
export class InMemoryDependencyBumpLedger implements DependencyBumpLedger {
  private readonly states = new Map<string, DependencyBumpState>();

  async get(projectId: string): Promise<DependencyBumpState | null> {
    const state = this.states.get(projectId);
    return state ? structuredClone(state) : null;
  }

  async update<T>(
    projectId: string,
    change: (state: DependencyBumpState | null) => { state: DependencyBumpState; result: T },
  ): Promise<T> {
    const current = this.states.get(projectId);
    const { state, result } = change(current ? structuredClone(current) : null);
    this.states.set(projectId, DependencyBumpState.parse(state));
    return result;
  }
}
