import {
  InMemoryWorkTracker,
  type NewTicket,
  type Project,
  type PullRequest,
  type Stage,
  type Ticket,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import {
  PR_SWEEP_INTERVAL_MS,
  PR_SWEEP_MAX_PR_READS,
  PullRequestSweep,
  needsCheck,
  repoOfPullRequestUrl,
} from "./pull-request-sweep";
import { PullRequestTickets } from "./pull-requests";
import { TicketService } from "./tickets";

const REPO = "albernhagen/andy-intelligence";

const story: NewTicket = {
  type: "feature",
  title: "Board",
  body: "Andy can't see tickets.",
  acceptanceCriteria: ["WHEN Andy opens the board THE SYSTEM SHALL list tickets"],
  size: "S",
  sizeReason: "one screen",
};

const pr = (number: number, key: string, state: PullRequest["state"]): PullRequest => ({
  number,
  state,
  draft: false,
  title: `${key}: something`,
  bodyFirstLine: "",
  fromFork: false,
  intoDefaultBranch: true,
  headRef: `${key}/something`,
  headSha: "abc",
  baseRef: "main",
  url: `https://github.com/${REPO}/pull/${number}`,
});

describe("repoOfPullRequestUrl", () => {
  it("GivenUrls_WhenParsed_ThenOnlyGitHubPullRequestUrlsGiveARepo", () => {
    expect(repoOfPullRequestUrl(`https://github.com/${REPO}/pull/480`)).toBe(REPO);
    expect(repoOfPullRequestUrl("https://example.com/a/b/pull/1")).toBeNull();
    expect(repoOfPullRequestUrl(`https://github.com/${REPO}/issues/4`)).toBeNull();
  });
});

describe("needsCheck", () => {
  it("GivenLinkStatesAndStages_WhenChecked_ThenOnlyOpenLinksOrHalfAppliedMovesAreRead", () => {
    expect(needsCheck("open", "in_progress")).toBe(true);
    expect(needsCheck("merged", "ready_for_review")).toBe(true);
    expect(needsCheck("merged", "ready")).toBe(true);
    expect(needsCheck("merged", "in_progress")).toBe(false);
    expect(needsCheck("closed", "ready_for_review")).toBe(true);
    expect(needsCheck("closed", "in_progress")).toBe(false);
  });
});

describe("PullRequestSweep", () => {
  let clock: number;
  let tracker: InMemoryWorkTracker;
  let service: TicketService;
  let project: Project;
  let github: Map<number, PullRequest>;
  let getPullRequest: Mock<(repo: string, n: number) => Promise<PullRequest | null>>;
  let sweep: PullRequestSweep;

  beforeEach(async () => {
    clock = Date.parse("2026-12-05T12:00:00.000Z");
    tracker = new InMemoryWorkTracker(() => new Date((clock += 1000)));
    service = new TicketService(tracker);
    project = await tracker.createProject({ name: "AI", key: "AI", repos: [REPO] });
    github = new Map();
    getPullRequest = vi.fn(async (_repo: string, n: number) => github.get(n) ?? null);
    const prTickets = new PullRequestTickets(service, tracker, { verifying: false });
    sweep = new PullRequestSweep(tracker, { getPullRequest }, prTickets, () => new Date(clock));
  });

  /** A ticket at `stage` whose latest link is PR `number` in `linked` state; GitHub says `now`. */
  async function linked(
    stage: Stage,
    number: number,
    linkedState: PullRequest["state"],
    githubState: PullRequest["state"],
  ): Promise<Ticket> {
    let t = await service.create(project.id, story, "andy");
    if (stage !== "backlog") {
      t = await service.move(project.id, t.id, stage, "andy", { force: true, reason: "setup" });
    }
    const p = pr(number, t.key, linkedState);
    await tracker.linkPullRequest(project.id, t.id, { ...p, mergeSha: null }, "system");
    github.set(number, { ...p, state: githubState });
    return t;
  }

  const reload = async (t: Ticket) => (await tracker.getTicket(project.id, t.id))!;

  it("GivenAMissedMerge_WhenSwept_ThenTheTicketIsDoneWithASweepComment", async () => {
    const t = await linked("ready_for_review", 480, "open", "merged");
    const result = await sweep.sweep(project);
    expect(result.applied).toEqual([{ ticket: t.key, pr: 480, outcome: "merged" }]);
    expect((await reload(t)).stage).toBe("done");
    const events = await tracker.listEvents(project.id, t.id);
    expect(events.at(-1)).toMatchObject({ kind: "comment", actor: "system" });
    expect(events.at(-1)?.body).toContain("PR sweep");
  });

  it("GivenAMissedMergeOfAPrThatCouldntMerge_WhenSwept_ThenTheFlagIsClearedLikeTheWebhook", async () => {
    project = await tracker.updateProject(project.id, { deployKind: "cloud-run" });
    const prTickets = new PullRequestTickets(service, tracker, { verifying: true });
    sweep = new PullRequestSweep(tracker, { getPullRequest }, prTickets, () => new Date(clock));
    const t = await linked("ready_for_review", 482, "open", "merged");
    await service.flag(project.id, t.id, "system", {
      cause: "merge_failed",
      note: "The merge queue dropped PR #482: checks failed.",
    });
    await sweep.sweep(project);
    expect(await reload(t)).toMatchObject({ stage: "verifying", needsAttention: false });
  });

  it("GivenAMissedClose_WhenSwept_ThenReworkAndNeedsYouLikeTheWebhook", async () => {
    const t = await linked("ready_for_review", 481, "open", "closed");
    await sweep.sweep(project);
    const after = await reload(t);
    expect(after.stage).toBe("in_progress");
    expect(after.needsAttention).toBe(true);
  });

  it("GivenAnOpenPrOrALinkAlreadyMerged_WhenSwept_ThenNothingChanges", async () => {
    const open = await linked("ready_for_review", 482, "open", "open");
    // AI-515: the merge was seen, then a failed verify moved it back. Not a missed event.
    const verified = await linked("in_progress", 483, "merged", "merged");
    const result = await sweep.sweep(project);
    expect(result.applied).toEqual([]);
    expect((await reload(open)).stage).toBe("ready_for_review");
    expect((await reload(verified)).stage).toBe("in_progress");
    expect(getPullRequest).toHaveBeenCalledTimes(1);
  });

  it("GivenApplyThrowsOnOneTicket_WhenSwept_ThenTheRestAreSweptAndTheNextRunRetries", async () => {
    const first = await linked("ready_for_review", 490, "open", "merged");
    const second = await linked("ready_for_review", 491, "open", "merged");
    const prTickets = new PullRequestTickets(service, tracker, { verifying: false });
    const real = prTickets.apply.bind(prTickets);
    let calls = 0;
    // The first apply writes the merged link, then its move fails (the half-applied case).
    vi.spyOn(prTickets, "apply").mockImplementation(async (event, p) => {
      if (calls++ === 0) {
        await tracker.linkPullRequest(
          project.id,
          first.id,
          { ...event.pullRequest, mergeSha: null },
          "system",
        );
        throw new Error("firestore write failed");
      }
      return real(event, p);
    });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const s = new PullRequestSweep(tracker, { getPullRequest }, prTickets, () => new Date(clock));
    const result = await s.sweep(project);
    expect(result.failed).toBe(1);
    expect((await reload(first)).stage).toBe("ready_for_review");
    expect((await reload(second)).stage).toBe("done");
    await s.sweep(project);
    expect((await reload(first)).stage).toBe("done");
    log.mockRestore();
  });

  it("GivenAMergedLinkThenADeliberateMoveBack_WhenSwept_ThenTheMoveStands", async () => {
    const t = await linked("ready_for_review", 493, "open", "merged");
    await sweep.sweep(project);
    expect((await reload(t)).stage).toBe("done");
    // Andy reopens it for follow-up work before a new PR exists.
    await service.move(project.id, t.id, "ready", "andy", { force: true, reason: "follow-up" });
    clock += PR_SWEEP_INTERVAL_MS;
    const result = await sweep.sweep(project);
    expect(result.applied).toEqual([]);
    expect((await reload(t)).stage).toBe("ready");
  });

  it("GivenAnEpicBranchMergeAlreadyLinked_WhenSwept_ThenNotReapplied", async () => {
    const t = await linked("ready_for_review", 492, "merged", "merged");
    github.set(492, { ...github.get(492)!, intoDefaultBranch: false });
    const result = await sweep.sweep(project);
    expect(result.applied).toEqual([]);
    expect(
      (await tracker.listEvents(project.id, t.id)).filter((e) => e.kind === "comment"),
    ).toEqual([]);
  });

  it("GivenGitHubFails_WhenSwept_ThenNothingChangesAndTheFailureCounts", async () => {
    const t = await linked("ready_for_review", 484, "open", "merged");
    getPullRequest.mockRejectedValueOnce(new Error("502"));
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const result = await sweep.sweep(project);
    expect(result).toMatchObject({ failed: 1, applied: [] });
    expect((await reload(t)).stage).toBe("ready_for_review");
    expect(log.mock.calls.some(([line]) => String(line).includes("couldn't read GitHub"))).toBe(
      true,
    );
    log.mockRestore();
  });

  it("GivenDoneCancelledArchivedOrVerifyingTickets_WhenSwept_ThenNeverRead", async () => {
    const done = await linked("done", 485, "open", "merged");
    await service.archive(project.id, done.id, true, "andy");
    const cancelled = await linked("ready_for_review", 486, "open", "merged");
    await service.cancel(project.id, cancelled.id, "andy");
    await linked("verifying", 487, "open", "merged");
    const result = await sweep.sweep(project);
    expect(result).toMatchObject({ linksRead: 0, prsRead: 0, applied: [] });
  });

  it("GivenALinkToAnotherRepoOrAPrNamingAnotherTicket_WhenSwept_ThenSkipped", async () => {
    const t = await linked("ready_for_review", 488, "open", "merged");
    github.set(488, { ...github.get(488)!, headRef: "AI-999/other" });
    const other = await service.create(project.id, story, "andy");
    await service.move(project.id, other.id, "ready_for_review", "andy", {
      force: true,
      reason: "x",
    });
    await tracker.linkPullRequest(
      project.id,
      other.id,
      { number: 9, url: "https://github.com/someone/else/pull/9", state: "open", mergeSha: null },
      "system",
    );
    const result = await sweep.sweep(project);
    expect(result.applied).toEqual([]);
    expect((await reload(t)).stage).toBe("ready_for_review");
    expect(getPullRequest).toHaveBeenCalledTimes(1);
  });

  it("GivenMoreOpenPrsThanTheCap_WhenSweptTwice_ThenEachRunReadsAtMostTheCapAndRotates", async () => {
    const n = PR_SWEEP_MAX_PR_READS + 3;
    for (let i = 0; i < n; i++) await linked("ready_for_review", 500 + i, "open", "open");
    expect((await sweep.sweep(project)).prsRead).toBe(PR_SWEEP_MAX_PR_READS);
    await sweep.sweep(project);
    const read = new Set(getPullRequest.mock.calls.map(([, num]) => num));
    expect(read.size).toBe(n);
  });

  it("GivenARecentSweep_WhenTriggeredAgainWithinTheInterval_ThenSkipped", async () => {
    await linked("ready_for_review", 489, "open", "open");
    expect(await sweep.maybeSweep(project)).not.toBeNull();
    expect(await sweep.maybeSweep(project)).toBeNull();
    clock += PR_SWEEP_INTERVAL_MS;
    expect(await sweep.maybeSweep(project)).not.toBeNull();
  });

  it("GivenTheStoreFails_WhenTriggered_ThenLoggedAndNeverThrown", async () => {
    vi.spyOn(tracker, "listTickets").mockRejectedValueOnce(new Error("firestore down"));
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await expect(sweep.maybeSweep(project)).resolves.toBeNull();
    expect(log.mock.calls.some(([line]) => String(line).includes("sweep failed"))).toBe(true);
    log.mockRestore();
  });
});
