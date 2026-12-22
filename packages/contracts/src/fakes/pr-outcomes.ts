import { MAX_PR_REVIEW_FAILURES, StoredPrOutcome } from "../entities/pr-outcomes";
import type { PrOutcomeStore } from "../ports/pr-outcomes";

/** In-memory PrOutcomeStore; each method runs without an await in between, so it is atomic. */
export class InMemoryPrOutcomeStore implements PrOutcomeStore {
  private readonly records = new Map<string, StoredPrOutcome>();

  constructor(private readonly now: () => Date = () => new Date()) {}

  private upsert(
    projectId: string,
    repo: string,
    number: number,
    change: (r: StoredPrOutcome) => StoredPrOutcome,
  ): void {
    const key = `${repo.toLowerCase()}#${number}`;
    const stored = this.records.get(key) ?? {
      projectId,
      repo,
      number,
      ciFailed: false,
      reviewFailures: [],
      mergedAt: null,
      ticketKey: null,
      updatedAt: this.now().toISOString(),
    };
    const next = StoredPrOutcome.parse({ ...change(stored), updatedAt: this.now().toISOString() });
    this.records.set(key, next);
  }

  async noteFailure(
    projectId: string,
    repo: string,
    number: number,
    failure: { ci: boolean; review: string | null },
  ): Promise<void> {
    this.upsert(projectId, repo, number, (r) => ({
      ...r,
      ciFailed: r.ciFailed || failure.ci,
      reviewFailures:
        failure.review && !r.reviewFailures.includes(failure.review)
          ? [...r.reviewFailures, failure.review].slice(0, MAX_PR_REVIEW_FAILURES)
          : r.reviewFailures,
    }));
  }

  async markMerged(
    projectId: string,
    repo: string,
    number: number,
    mergedAt: string,
    ticketKey: string | null,
  ): Promise<void> {
    this.upsert(projectId, repo, number, (r) => ({
      ...r,
      mergedAt: r.mergedAt ?? mergedAt,
      ticketKey,
    }));
  }

  async listMergedBetween(projectId: string, from: string, to: string, limit: number) {
    const inRange = [...this.records.values()]
      .filter((r) => r.mergedAt !== null && r.mergedAt >= from && r.mergedAt <= to)
      .sort((a, b) => (b.mergedAt ?? "").localeCompare(a.mergedAt ?? ""));
    const read = inRange.slice(0, limit);
    return {
      outcomes: structuredClone(read.filter((r) => r.projectId === projectId)),
      complete: inRange.length < limit,
    };
  }

  async listLatestMerged(limit: number) {
    const merged = [...this.records.values()]
      .filter((r) => r.mergedAt !== null)
      .sort((a, b) => (b.mergedAt ?? "").localeCompare(a.mergedAt ?? ""));
    return {
      outcomes: structuredClone(merged.slice(0, limit)),
      complete: merged.length < limit,
    };
  }
}
