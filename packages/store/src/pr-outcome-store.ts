import type { Firestore } from "@google-cloud/firestore";
import { MAX_PR_REVIEW_FAILURES, StoredPrOutcome, type PrOutcomeStore } from "@andy/contracts";

/**
 * `prOutcomes/{repo}#{number}`: server-only, like every collection (the rules deny all client
 * access). A new collection: nothing to migrate, no SCHEMA_VERSION bump.
 */
export const PR_OUTCOMES_COLLECTION = "prOutcomes";

/** The repo lower-cased and percent-encoded (no "/" in a document id), then `#` and the number. */
export const prOutcomeDocId = (repo: string, number: number) =>
  `${encodeURIComponent(repo.toLowerCase())}#${number}`;

/** A stored record, or null when it doesn't parse (it is then started afresh). */
function parsed(data: unknown): StoredPrOutcome | null {
  const result = StoredPrOutcome.safeParse(data);
  return result.success ? result.data : null;
}

/** PrOutcomeStore on Firestore (AI-626, ADR-0229). */
export class FirestorePrOutcomeStore implements PrOutcomeStore {
  constructor(
    private readonly db: Firestore,
    private readonly now: () => Date = () => new Date(),
  ) {}

  private col() {
    return this.db.collection(PR_OUTCOMES_COLLECTION);
  }

  private async upsert(
    projectId: string,
    repo: string,
    number: number,
    change: (r: StoredPrOutcome) => StoredPrOutcome,
  ): Promise<void> {
    const ref = this.col().doc(prOutcomeDocId(repo, number));
    await this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const updatedAt = this.now().toISOString();
      const stored = (snap.exists ? parsed(snap.data()) : null) ?? {
        projectId,
        repo,
        number,
        ciFailed: false,
        reviewFailures: [],
        mergedAt: null,
        ticketKey: null,
        updatedAt,
      };
      tx.set(ref, StoredPrOutcome.parse({ ...change(stored), updatedAt }));
    });
  }

  async noteFailure(
    projectId: string,
    repo: string,
    number: number,
    failure: { ci: boolean; review: string | null },
  ): Promise<void> {
    await this.upsert(projectId, repo, number, (r) => ({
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
    await this.upsert(projectId, repo, number, (r) => ({
      ...r,
      mergedAt: r.mergedAt ?? mergedAt,
      ticketKey,
    }));
  }

  async listMergedBetween(projectId: string, from: string, to: string, limit: number) {
    // Bounded in the query, on `mergedAt`'s automatic single-field index. The project filter
    // runs in memory: an equality plus a range would need a composite index (Terraform), so
    // other projects' PRs count toward the cap, as in the run store's listEndedBetween.
    const snap = await this.col()
      .where("mergedAt", ">=", from)
      .where("mergedAt", "<=", to)
      .orderBy("mergedAt", "desc")
      .limit(limit)
      .get();
    const outcomes = snap.docs.flatMap((d) => {
      const r = parsed(d.data());
      return r && r.projectId === projectId ? [r] : [];
    });
    return { outcomes, complete: snap.size < limit };
  }

  async listLatestMerged(limit: number) {
    // `> ""` keeps only string merge times: an unmerged PR's null sorts outside a string range.
    const snap = await this.col()
      .where("mergedAt", ">", "")
      .orderBy("mergedAt", "desc")
      .limit(limit)
      .get();
    const outcomes = snap.docs.flatMap((d) => {
      const r = parsed(d.data());
      return r && r.mergedAt !== null ? [r] : [];
    });
    return { outcomes, complete: snap.size < limit };
  }
}
