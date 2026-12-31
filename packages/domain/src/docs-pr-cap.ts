import { DomainError } from "./errors";

/** Docs PRs opened per instance per rolling hour (ADR-0028); more are refused until it frees. */
export const DOCS_PRS_PER_HOUR = 5;
const HOUR_MS = 60 * 60_000;

/** Counts the docs PRs this instance opened in the last hour (AI-740). */
export class DocsPrCap {
  private readonly opened: number[] = [];

  /** When a place frees again; null while there is room. */
  until(now: Date): Date | null {
    while (this.opened.length > 0 && now.getTime() - (this.opened[0] ?? 0) >= HOUR_MS) {
      this.opened.shift();
    }
    const oldest = this.opened[0];
    return oldest === undefined || this.opened.length < DOCS_PRS_PER_HOUR
      ? null
      : new Date(oldest + HOUR_MS);
  }

  /** Refuses with the limit when no place is free. */
  check(now: Date): void {
    if (this.until(now)) {
      throw new DomainError(
        "rate_limited",
        `at most ${DOCS_PRS_PER_HOUR} docs PRs an hour; try again later`,
      );
    }
  }

  /** Takes a place, or refuses with the limit. */
  take(now: Date): void {
    this.check(now);
    this.opened.push(now.getTime());
  }

  /** Gives the last place back: its PR didn't open. */
  giveBack(): void {
    this.opened.pop();
  }
}
