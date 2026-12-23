import { InMemoryMergeQueueStore, type MergeQueueEntry } from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_HEAD_HOLD_MS, MergeQueue, type QueueJudge, type QueueJudgement } from "./merge-queue";

/** AI-851 through the real queue: `offer` and `advance` use the order, not just the helpers. */

const REPO = "owner/repo";
const sha = (n: number) => n.toString(16).padStart(40, "0");

interface Pr {
  head: string;
  contains: string;
  checks: "green" | "pending" | "failed";
  open: boolean;
}

/** A repo whose merges move the default branch; a sync makes a new head on the tip. */
class Repo implements QueueJudge {
  tip = sha(1);
  private next = 100;
  readonly prs = new Map<number, Pr>();
  readonly merges: number[] = [];
  readonly syncs: number[] = [];

  add(n: number, pr: Partial<Pr> = {}): void {
    this.prs.set(n, {
      head: sha(this.next++),
      contains: this.tip,
      checks: "green",
      open: true,
      ...pr,
    });
  }

  synced(n: number): void {
    Object.assign(this.prs.get(n)!, {
      head: sha(this.next++),
      contains: this.tip,
      checks: "green",
    });
  }

  async judge(_repo: string, entry: MergeQueueEntry): Promise<QueueJudgement> {
    const pr = this.prs.get(entry.number);
    if (!pr?.open) return { state: "gone", detail: "closed" };
    if (pr.checks === "failed")
      return { state: "failed", headSha: pr.head, reasons: ["checks_failed"] };
    if (pr.checks === "pending")
      return { state: "pending", headSha: pr.head, reasons: ["checks_pending"] };
    if (pr.contains !== this.tip) return { state: "behind", headSha: pr.head };
    return { state: "merge", headSha: pr.head, baseRef: "main", baseSha: this.tip };
  }

  async merge(_repo: string, entry: MergeQueueEntry, headSha: string) {
    const pr = this.prs.get(entry.number)!;
    if (!pr.open || pr.head !== headSha) return { merged: false as const, error: "head moved" };
    pr.open = false;
    this.merges.push(entry.number);
    this.tip = sha(this.next++);
    return { merged: true as const, sha: this.tip };
  }

  async requestSync(_repo: string, entry: MergeQueueEntry) {
    this.syncs.push(entry.number);
  }

  async needsYou() {}

  async branchSha() {
    return this.tip;
  }
}

describe("MergeQueue order (AI-851)", () => {
  let store: InMemoryMergeQueueStore;
  let repo: Repo;
  let q: MergeQueue;
  let clock = new Date("2026-12-14T10:00:00.000Z");
  const offer = (n: number, blockedBy: string[] = [], rank: string | null = null, urgent = false) =>
    q.offer(REPO, {
      projectId: "ai",
      number: n,
      kind: "gate",
      actor: "system",
      headSha: repo.prs.get(n)!.head,
      ticket: { ticketKey: `AI-${n}`, blockedBy, rank, urgent },
    });
  const queued = async () => (await store.get(REPO)).entries.map((e) => e.number);

  beforeEach(() => {
    clock = new Date("2026-12-14T10:00:00.000Z");
    store = new InMemoryMergeQueueStore();
    repo = new Repo();
    let holders = 0;
    q = new MergeQueue(
      store,
      repo,
      () => clock,
      () => `holder-${++holders}`,
    );
    q.register("gate", repo);
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  it("GivenBDependsOnAAndBOfferedFirst_WhenAIsOffered_ThenAMergesBeforeB", async () => {
    repo.add(1);
    repo.add(2, { checks: "pending" });
    expect((await offer(2, ["AI-1"])).result).toBe("queued");
    expect(await offer(1)).toMatchObject({ result: "merged" });
    expect(repo.merges).toEqual([1]);
    expect(await queued()).toEqual([2]);
  });

  it("GivenABlockerParkedOnItsSync_WhenItsDependentIsClean_ThenTheDependentWaitsForIt", async () => {
    repo.add(1, { contains: sha(0) });
    repo.add(2);
    await offer(1);
    expect(repo.syncs).toEqual([1]);
    expect((await offer(2, ["AI-1"])).result).toBe("queued");
    expect(repo.merges).toEqual([]);
    repo.synced(1);
    await q.advance(REPO, [1]);
    expect(repo.merges[0]).toBe(1);
  });

  it("GivenTheFrontPrsChecksFail_WhenJudged_ThenItIsDroppedAndItsDependentGoesNext", async () => {
    repo.add(1, { checks: "failed" });
    repo.add(2, { checks: "pending" });
    await offer(2, ["AI-1"]);
    await offer(1);
    expect(await queued()).toEqual([2]);
    repo.prs.get(2)!.checks = "green";
    await q.advance(REPO, [2]);
    expect(repo.merges).toEqual([2]);
  });

  it("GivenTwoUnrelatedPrs_WhenQueued_ThenLowerBoardRankGoesFirst", async () => {
    repo.add(1, { checks: "pending" });
    repo.add(2, { checks: "pending" });
    await offer(1, [], "0000000900");
    await offer(2, [], "0000000100");
    expect(await queued()).toEqual([2, 1]);
  });

  it("GivenAnUrgentTicketsPr_WhenQueued_ThenItGoesAheadOfALowerRankedPr", async () => {
    repo.add(1, { checks: "pending" });
    repo.add(2, { checks: "pending" });
    await offer(1, [], "0000000100");
    await offer(2, [], "0000000900", true);
    expect(await queued()).toEqual([2, 1]);
  });

  it("GivenAQueuedPrsTicketBecomesUrgentOrStopsBeing_WhenOfferedAgain_ThenTheEntryAndOrderFollow", async () => {
    repo.add(1, { checks: "pending" });
    repo.add(2, { checks: "pending" });
    await offer(1, [], "0000000100");
    await offer(2, [], "0000000900");
    expect(await queued()).toEqual([1, 2]);
    await offer(2, [], "0000000900", true);
    expect(await queued()).toEqual([2, 1]);
    expect((await store.get(REPO)).entries[0]!.urgent).toBe(true);
    await offer(2, [], "0000000900", false);
    expect(await queued()).toEqual([1, 2]);
  });

  it("GivenAnUrgentPrWhoseChecksArePending_WhenJudged_ThenItMergesOnlyOnceGreen", async () => {
    repo.add(1, { checks: "pending" });
    await offer(1, [], "0000000900", true);
    expect(repo.merges).toEqual([]);
    expect(await queued()).toEqual([1]);
    repo.prs.get(1)!.checks = "green";
    await q.advance(REPO, [1]);
    expect(repo.merges).toEqual([1]);
  });

  it("GivenAJudgedPrMovedBehindALowerRank_WhenItsHoldCapPasses_ThenItIsNotDroppedAsStuck", async () => {
    repo.add(1, { checks: "pending" });
    repo.add(2, { checks: "pending" });
    await offer(1, [], "0000000900");
    expect((await store.get(REPO)).entries[0]!.judgedSince).not.toBeNull();
    await offer(2, [], "0000000100");
    expect((await store.get(REPO)).entries.map((e) => [e.number, e.judgedSince])).toEqual([
      [2, clock.toISOString()],
      [1, null],
    ]);
    // Past the cap: 2 is stale and dropped; 1 only waited behind it, so it stays and merges.
    clock = new Date(clock.getTime() + MAX_HEAD_HOLD_MS + 60_000);
    repo.prs.get(1)!.checks = "green";
    await q.advance(REPO, [1]);
    expect(repo.merges).toEqual([1]);
  });

  it("GivenAJudgedPrWhoseBlockerIsQueuedAhead_WhenItWaits_ThenItsHoldCapRestarts", async () => {
    repo.add(1, { contains: sha(0) });
    repo.add(2, { checks: "pending" });
    await offer(2, ["AI-1"]);
    await offer(1);
    const entries = (await store.get(REPO)).entries;
    expect(entries.map((e) => e.number)).toEqual([1, 2]);
    expect(entries[1]!.judgedSince).toBeNull();
  });
});
