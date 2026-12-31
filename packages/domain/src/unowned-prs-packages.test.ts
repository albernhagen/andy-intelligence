import {
  InMemoryCodeHost,
  InMemoryWorkTracker,
  fakeOpenPrs,
  type HeadCheck,
  type OpenPullRequest,
  type Project,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PackagesPrFlow } from "./packages-prs";
import { TicketService } from "./tickets";
import { UnownedPullRequests } from "./unowned-prs";
import { recommendationOf } from "./unowned-recommend";

const REPO = "albernhagen/andy-intelligence";
const NOW = new Date("2026-12-30T12:00:00.000Z");
const H = 60 * 60_000;
const HEAD = "a".repeat(40);
const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();
const url = `https://github.com/${REPO}/pull/50`;
const pr = (over: Partial<OpenPullRequest> = {}): OpenPullRequest => ({
  number: 50,
  url,
  draft: false,
  fromFork: false,
  headRef: "packages/run1",
  headSha: HEAD,
  bodyFirstLine: "What changed: a package.",
  title: "AI-50: Add zod",
  author: InMemoryCodeHost.APP_LOGIN,
  authorKind: "app",
  createdAt: ago(5 * 60_000),
  ...over,
});
const check = (
  name: string,
  conclusion: HeadCheck["conclusion"],
  completedAt: string | null,
): HeadCheck => ({
  name,
  status: conclusion ? "completed" : "in_progress",
  conclusion,
  sourceId: null,
  id: 1,
  url: null,
  completedAt,
});

describe("a packages PR a build waits on (AI-1435)", () => {
  let host: InMemoryCodeHost;
  let tracker: InMemoryWorkTracker;
  let project: Project;
  let sweeper: UnownedPullRequests;
  const start = vi.fn(async () => ({}));
  const updateOwnedPr = vi.fn(async () => ({ id: "sync-1" }));
  const tickets = async () => tracker.listTickets(project.id);
  const list = (p: OpenPullRequest, checks: HeadCheck[] = []) => {
    fakeOpenPrs(host).set(REPO, { items: [p], complete: true });
    host.pullRequests.set(50, {
      pullRequest: {
        number: 50,
        state: "open",
        draft: false,
        title: p.title,
        bodyFirstLine: p.bodyFirstLine,
        fromFork: false,
        intoDefaultBranch: true,
        headRef: p.headRef,
        headSha: p.headSha,
        baseRef: "main",
        url,
      },
      files: { items: [], complete: true },
      checks: { items: checks, complete: true },
      commits: { items: [{ sha: HEAD, author: p.author, verified: true }], complete: true },
    });
  };
  let settled: ReturnType<typeof vi.fn<PackagesPrFlow["settled"]>>;
  beforeEach(async () => {
    vi.clearAllMocks();
    vi.spyOn(console, "log").mockImplementation(() => {});
    host = new InMemoryCodeHost([
      { fullName: REPO, defaultBranch: "main", private: false, url: `https://github.com/${REPO}` },
    ]);
    host.requiredChecks = [{ name: "ci", sourceId: null }];
    tracker = new InMemoryWorkTracker(() => NOW);
    project = await tracker.createProject({ name: "AI", key: "AI", repos: [REPO] });
    project = await tracker.updateProject(project.id, { buildEnabled: true });
    const service = new TicketService(
      tracker,
      null,
      async () => {},
      () => NOW,
    );
    sweeper = new UnownedPullRequests(
      host,
      tracker,
      () => service,
      { start, activeForTicket: async () => [] } as never,
      { updateOwnedPr: updateOwnedPr as never },
      () => NOW,
    );
    settled = vi.fn(async () => {});
    sweeper.releasePackagesWith({ settled });
  });

  it("GivenItConflicts_WhenSwept_ThenItsBuildIsReleasedFirstAndItCloses", async () => {
    list(pr());
    host.conflictsWithDefault.add(HEAD);
    const result = await sweeper.sweep(project);
    expect(result.closed).toEqual([50]);
    expect(host.closedWithComment).toHaveLength(1);
    expect(settled.mock.calls[0]!.slice(1)).toEqual([50, "outdated"]);
    expect((await tickets())[0]!.stage).toBe("cancelled");
    expect(updateOwnedPr).not.toHaveBeenCalled();
  });

  it("GivenARedCheck_WhenItStaysRed_ThenItsOwnerIsFlaggedToCloseItAndNoFixIsFiled", async () => {
    list(pr({ createdAt: ago(5 * H) }), [check("ci", "failure", ago(4 * H))]);
    await sweeper.sweep(project);
    const all = await tickets();
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ needsAttention: true });
    const note = (all[0]!.needsYouReason as { note: string }).note;
    expect(note).toContain("adds packages a build needs");
    expect(note).toContain("closing it hands the build back");
    expect(recommendationOf(note)).toBe("close");
    expect(start).not.toHaveBeenCalled();
  });

  it("GivenItsChecksStillRun_WhenSwept_ThenNothingIsAskedOfAndy", async () => {
    list(pr(), [check("ci", null, null)]);
    await sweeper.sweep(project);
    expect((await tickets()).some((t) => t.needsAttention)).toBe(false);
    expect(settled).not.toHaveBeenCalled();
  });

  it("GivenItAddsAScriptAndItsChecksPassed_WhenSwept_ThenAndyIsAskedToMergeItAtOnce", async () => {
    // AI-1455 (ADR-0732): the merge queue never takes it, and a build waits on it.
    const green = [check("ci", "success", ago(60_000))];
    list(pr({ headRef: "packages/scripts/run1" }), green);
    expect((await sweeper.sweep(project)).flagged).toEqual([50]);
    const note = ((await tickets())[0]!.needsYouReason as { note: string }).note;
    expect(note).toContain("adds a script to package.json");
    expect(recommendationOf(note)).toBe("review_merge");
    expect((await sweeper.sweep(project)).flagged).toEqual([]);
  });

  it.each([
    ["it adds no script", "packages/run1", "success"],
    ["its checks still run", "packages/scripts/run1", null],
  ] as const)("GivenAYoungPr, %s_WhenSwept_ThenAndyIsNotAsked", async (_what, headRef, ci) => {
    list(pr({ headRef }), [check("ci", ci, ci && ago(60_000))]);
    expect((await sweeper.sweep(project)).flagged).toEqual([]);
  });

  it.each([
    ["merged", "merged"],
    ["closed", "closed"],
  ] as const)("GivenItIs %s_WhenItsOwnerSettles_ThenTheWaitingBuildIsTold", async (state, how) => {
    list(pr(), [check("ci", null, null)]);
    await sweeper.sweep(project);
    host.pullRequests.get(50)!.pullRequest.state = state;
    fakeOpenPrs(host).set(REPO, { items: [], complete: true });
    await sweeper.sweep(project);
    expect(settled).toHaveBeenCalledWith(expect.objectContaining({ key: "AI-1" }), 50, how);
  });
});
