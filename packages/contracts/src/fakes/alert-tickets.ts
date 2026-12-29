import { AlertTicketState } from "../entities/alert-tickets";
import type { AlertTicketLedger } from "../ports/alert-tickets";

/** In-memory AlertTicketLedger: one state per project, updated synchronously (atomically). */
export class InMemoryAlertTicketLedger implements AlertTicketLedger {
  private readonly states = new Map<string, AlertTicketState>();

  async get(projectId: string): Promise<AlertTicketState | null> {
    const state = this.states.get(projectId);
    return state ? structuredClone(state) : null;
  }

  async update<T>(
    projectId: string,
    change: (state: AlertTicketState | null) => { state: AlertTicketState; result: T },
  ): Promise<T> {
    const current = this.states.get(projectId);
    const { state, result } = change(current ? structuredClone(current) : null);
    this.states.set(projectId, AlertTicketState.parse(state));
    return result;
  }
}
