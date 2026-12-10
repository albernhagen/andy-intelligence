import { AutopilotLogState } from "../entities/autopilot";
import type { AutopilotLog } from "../ports/autopilot";

/** In-memory AutopilotLog: one log per project, updated synchronously (atomically). */
export class InMemoryAutopilotLog implements AutopilotLog {
  private readonly states = new Map<string, AutopilotLogState>();

  async get(projectId: string): Promise<AutopilotLogState | null> {
    const state = this.states.get(projectId);
    return state ? structuredClone(state) : null;
  }

  async update<T>(
    projectId: string,
    change: (state: AutopilotLogState | null) => { state: AutopilotLogState; result: T },
  ): Promise<T> {
    const current = this.states.get(projectId);
    const { state, result } = change(current ? structuredClone(current) : null);
    this.states.set(projectId, AutopilotLogState.parse(state));
    return result;
  }
}
