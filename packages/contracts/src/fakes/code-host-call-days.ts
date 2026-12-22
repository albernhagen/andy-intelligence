import { CodeHostCallDay } from "../entities/code-host-call-days";
import type { CodeHostCallDayStore } from "../ports/code-host-call-days";

/** In-memory CodeHostCallDayStore. `failNext` makes the next `add` throw, for the meter's tests. */
export class InMemoryCodeHostCallDayStore implements CodeHostCallDayStore {
  private readonly calls = new Map<string, number>();
  failNext = false;

  async add(counts: readonly CodeHostCallDay[]): Promise<void> {
    const parsed = counts.map((c) => CodeHostCallDay.parse(c));
    if (this.failNext) {
      this.failNext = false;
      throw new Error("store unavailable");
    }
    for (const c of parsed) {
      const key = `${c.projectId ?? ""}/${c.day}`;
      this.calls.set(key, (this.calls.get(key) ?? 0) + c.calls);
    }
  }

  async list(projectId: string | null, days: readonly string[]): Promise<CodeHostCallDay[]> {
    return days.flatMap((day) => {
      const calls = this.calls.get(`${projectId ?? ""}/${day}`);
      return calls === undefined ? [] : [{ projectId, day, calls }];
    });
  }
}
