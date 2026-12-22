import type { Firestore } from "@google-cloud/firestore";
import {
  REVIEW_VERDICT_LIMITS,
  ReviewVerdict,
  ReviewerRole,
  recentFindings,
  verdictKey,
  verdictPruneRoom,
  type RecentFindingsQuery,
  type ReviewFinding,
  type ReviewFindingLog,
} from "@andy/contracts";
import { collections, typedCollection } from "./firestore";

/**
 * A guard on one project's verdict read (ADR-0028). Writes keep at most `maxPerProject`
 * (REVIEW_VERDICT_LIMITS.perProject) per project, so this is reached only if that cap changes;
 * the read then logs an error rather than hiding it.
 */
export const REVIEW_VERDICT_READ_MAX = 2 * REVIEW_VERDICT_LIMITS.perProject;

/**
 * ReviewFindingLog on Firestore (ADR-0097 PR B): `reviewVerdicts/{project~repo~pull~reviewer}`,
 * one document per reviewer's latest verdict on a PR. Recording replaces the document, counts the
 * project's verdicts, and past the cap deletes the oldest in one transaction (AI-957). One PR's
 * findings are direct reads of its reviewers' documents. Queries use one
 * equality filter only: no composite index, no rules change (server-only collection).
 */
export class FirestoreReviewFindingLog implements ReviewFindingLog {
  constructor(private readonly db: Firestore) {}

  private verdicts() {
    return typedCollection(this.db, collections.reviewVerdicts.path(), ReviewVerdict);
  }

  async recordVerdict(verdict: ReviewVerdict, maxPerProject: number): Promise<void> {
    const parsed = ReviewVerdict.parse(verdict);
    const id = verdictKey(parsed);
    await this.verdicts().doc(id).set(parsed);
    // AI-957: a count (one read per 1,000 entries) instead of every verdict of the project on
    // every write; a full log is pruned a fifth below the cap, so the full read is rare.
    const ofProject = this.verdicts().where("projectId", "==", parsed.projectId);
    const count = (await ofProject.count().get()).data().count;
    if (count <= maxPerProject) return;
    const keep = maxPerProject - verdictPruneRoom(maxPerProject);
    await this.db.runTransaction(async (tx) => {
      const read = await tx.get(ofProject.limit(REVIEW_VERDICT_READ_MAX));
      if (read.size >= REVIEW_VERDICT_READ_MAX) guardHit(parsed.projectId, read.size);
      const existing = read.docs.sort((a, b) =>
        b.data().recordedAt.localeCompare(a.data().recordedAt),
      );
      for (const stale of existing.slice(keep)) tx.delete(stale.ref);
    });
  }

  async forPull(projectId: string, repo: string, pullNumber: number): Promise<ReviewFinding[]> {
    const refs = ReviewerRole.options.map((reviewer) =>
      this.verdicts().doc(verdictKey({ projectId, repo, pullNumber, reviewer })),
    );
    const docs = await this.db.getAll(...refs);
    return docs.flatMap(
      (d): ReviewFinding[] => (d.data() as ReviewVerdict | undefined)?.findings ?? [],
    );
  }

  async recent(projectId: string, query: RecentFindingsQuery): Promise<ReviewFinding[]> {
    const snap = await this.verdicts()
      .where("projectId", "==", projectId)
      .limit(REVIEW_VERDICT_READ_MAX)
      .get();
    if (snap.size >= REVIEW_VERDICT_READ_MAX) guardHit(projectId, snap.size);
    return recentFindings(
      snap.docs.flatMap((d) => d.data().findings),
      query,
    );
  }
}

/** A project read reached `REVIEW_VERDICT_READ_MAX`: logged, not hidden (ADR-0028). */
function guardHit(projectId: string, read: number): void {
  console.error(
    JSON.stringify({
      severity: "ERROR",
      message: "review verdict read hit its guard; some verdicts were not read",
      component: "review-finding-log",
      projectId,
      read,
    }),
  );
}
