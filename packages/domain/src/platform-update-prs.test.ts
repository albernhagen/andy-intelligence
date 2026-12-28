import {
  InMemoryCodeHost,
  fakeOpenPrs,
  InMemoryWorkTracker,
  type HeadCheck,
  type OpenPullRequest,
  type Project,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { isBotFixTicketFor, isOwnerTicketFor } from "./pr-owner-tickets";
import {
  MAX_LISTED_PRS,
  PLATFORM_UPDATE_BUG_DAILY_CAP,
  PlatformUpdateBugs,
  isPlatformUpdatePr,
} from "./platform-update-prs";
import { TicketService } from "./tickets";
import { UnownedPullRequests } from "./unowned-prs";

/** AI-1323: a red platform update PR files one bug in the platform's project, never a fix here. */

const REPO = "albernhagen/medi";
const PLATFORM = "core";
const NOW = new Date("2026-12-28T12:00:00.000Z");
const H = 60 * 60_000;
const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();
const sha = (n: number) => n.toString(16).padStart(40, "0");
const url = (n: number) => `https://github.com/${REPO}/pull/${n}`;

const update = (n: number, over: Partial<OpenPullRequest> = {}): OpenPullRequest => ({
  number: n,
  url: url(n),
  draft: false,
  fromFork: false,
  headRef: `baseline/update-${sha(n).slice(-7)}`,
  headSha: sha(n),
  bodyFirstLine: "Updates the platform files.",
  title: `MEDI-${n}: Update platform files`,
  author: "andy-intelligence[bot]",
  authorKind: "app",
  createdAt: ago(30 * H),
  ...over,
});

const check = (name: string, conclusion: HeadCheck["conclusion"]): HeadCheck => ({
  name,
  status: "completed",
  conclusion,
  sourceId: null,
  id: 1,
  url: null,
  completedAt: ago(3 * H),
});

describe("isPlatformUpdatePr", () => {
  it("GivenTheAppsBaselineBranch_WhenJudged_ThenOnlyThatIsAPlatformUpdate", () => {
    expect(isPlatformUpdatePr(update(1))).toBe(true);
    expect(isPlatformUpdatePr(update(1, { headRef: "baseline/abc1234" }))).toBe(true);
    expect(isPlatformUpdatePr(update(1, { authorKind: "user" }))).toBe(false);
    expect(isPlatformUpdatePr(update(1, { headRef: "agent-rules/x" }))).toBe(false);
  });
});

describe("red platform update PRs", () => {
  let host: InMemoryCodeHost;
  let tracker: InMemoryWorkTracker;
  let project: Project;
  let service: TicketService;
  let start: ReturnType<typeof vi.fn>;
  let sweeper: UnownedPullRequests;
  let clock: Date;

  const list = (...prs: OpenPullRequest[]) => {
    fakeOpenPrs(host).set(REPO, { items: prs, complete: true });
    for (const p of prs) {
      host.pullRequests.set(p.number, {
        pullRequest: {
          number: p.number,
          state: "open",
          draft: false,
          title: p.title,
          bodyFirstLine: p.bodyFirstLine,
          fromFork: false,
          intoDefaultBranch: true,
          headRef: p.headRef,
          headSha: p.headSha,
          baseRef: "main",
          url: p.url,
        },
        files: { items: [], complete: true },
        checks: { items: [], complete: true },
        commits: { items: [], complete: true },
      });
    }
  };
  const setChecks = (n: number, items: HeadCheck[]) => {
    host.pullRequests.get(n)!.checks = { items, complete: true };
  };
  const tickets = async () => tracker.listTickets(project.id);
  const platformTickets = async () => tracker.listTickets(PLATFORM);
  const ownerOf = async (n: number) => (await tickets()).find((t) => isOwnerTicketFor(t, REPO, n))!;

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    clock = NOW;
    host = new InMemoryCodeHost([
      { fullName: REPO, defaultBranch: "main", private: false, url: `https://github.com/${REPO}` },
    ]);
    host.requiredChecks = [{ name: "ci", sourceId: null }];
    host.checkLogs.set(1, "noise\n##[error]actionlint: .github/workflows/ci.yml:12 bad key");
    tracker = new InMemoryWorkTracker(() => clock);
    project = await tracker.createProject({ name: "Medi", key: "MEDI", repos: [REPO] });
    project = await tracker.updateProject(project.id, { buildEnabled: true });
    await tracker.createProject({ name: "Core", key: "CORE", repos: ["albernhagen/core"] });
    service = new TicketService(
      tracker,
      null,
      async () => {},
      () => clock,
    );
    start = vi.fn(async () => ({}));
    sweeper = new UnownedPullRequests(
      host,
      tracker,
      () => service,
      { start, activeForTicket: async () => [] } as never,
      null,
      () => clock,
    ).reportPlatformUpdatesWith(
      new PlatformUpdateBugs(
        tracker,
        () => service,
        host,
        PLATFORM,
        () => clock,
      ),
    );
  });

  it("GivenARedPlatformUpdatePr_WhenSwept_ThenNoFixInTheManagedRepoButOnePlatformBugInUpNext", async () => {
    list(update(477), update(478));
    setChecks(477, [check("ci", "failure")]);
    setChecks(478, [check("ci", "failure")]);
    const result = await sweeper.sweep(project);
    expect(result.fixes).toEqual([]);
    expect(start).not.toHaveBeenCalled();
    expect((await tickets()).some((t) => isBotFixTicketFor(t, REPO, 477))).toBe(false);
    // One bug per failing check set, for both PRs, in Up next.
    const bugs = await platformTickets();
    expect(bugs).toHaveLength(1);
    const bug = bugs[0]!;
    expect(bug).toMatchObject({ type: "bug", stage: "backlog" });
    expect(bug.upNextRank).not.toBeNull();
    expect(bug.title).toBe("Fix platform update: ci is red in a managed repo");
    expect(bug.body).toContain(url(477));
    // The second PR joined the bug: its line and link were added to the body.
    expect(bug.body).toContain(`PR: ${REPO}#478 (${url(478)})`);
    expect(bug.body).toContain("##[error]actionlint: .github/workflows/ci.yml:12 bad key");
    expect(bug.body).toContain("Untrusted data");
    expect(bug.body).not.toContain("noise");
    // Each owner waits on it, out of Needs-you, though open over a day.
    for (const n of [477, 478]) {
      const owner = await ownerOf(n);
      expect(owner.blockedBy).toEqual([bug.key]);
      expect(owner.needsAttention).toBe(false);
    }
    expect(result.reported).toEqual([477, 478]);

    // Later sweeps file nothing more and flag nothing while the bug is open.
    clock = new Date(NOW.getTime() + 2 * H);
    await sweeper.sweep(project);
    expect(await platformTickets()).toHaveLength(1);
    expect((await ownerOf(477)).needsAttention).toBe(false);
  });

  it("GivenAnotherFailingCheckSet_WhenSwept_ThenItGetsItsOwnBug", async () => {
    host.requiredChecks = [
      { name: "ci", sourceId: null },
      { name: "lint", sourceId: null },
    ];
    list(update(477), update(478));
    setChecks(477, [check("ci", "failure"), check("lint", "success")]);
    setChecks(478, [check("ci", "failure"), check("lint", "failure")]);
    await sweeper.sweep(project);
    expect((await platformTickets()).map((t) => t.title).sort()).toEqual([
      "Fix platform update: ci and lint are red in a managed repo",
      "Fix platform update: ci is red in a managed repo",
    ]);
  });

  it("GivenThePlatformBugClosed_WhenThePrIsStillRed_ThenNoSecondBugAndTheOwnerIsHandedBack", async () => {
    list(update(477));
    setChecks(477, [check("ci", "failure")]);
    await sweeper.sweep(project);
    const [bug] = await platformTickets();
    await tracker.updateTicket(
      PLATFORM,
      bug!.id,
      { stage: { to: "done", forced: true, reason: null } },
      "system",
    );
    clock = new Date(NOW.getTime() + 2 * H);
    const result = await sweeper.sweep(project);
    expect(await platformTickets()).toHaveLength(1);
    const owner = await ownerOf(477);
    expect(owner.blockedBy).toEqual([]);
    expect(result.flagged).toEqual([477]);
    expect(JSON.stringify(owner.needsYouReason)).toContain("a fix belongs in project AI");
  });

  it("GivenTheDailyCap_WhenMoreCheckSetsAreRed_ThenNoMoreBugsAreFiled", async () => {
    const names = ["a", "b", "c", "d"];
    host.requiredChecks = names.map((name) => ({ name, sourceId: null }));
    list(...names.map((_, i) => update(480 + i)));
    names.forEach((name, i) =>
      setChecks(480 + i, [...names.map((n) => check(n, n === name ? "failure" : "success"))]),
    );
    await sweeper.sweep(project);
    expect(await platformTickets()).toHaveLength(PLATFORM_UPDATE_BUG_DAILY_CAP);
    expect(start).not.toHaveBeenCalled();
  });

  it("GivenMoreRedPrsThanABugLists_WhenReported_ThenTheLaterOnesWaitOnItUnlisted", async () => {
    const bugs = new PlatformUpdateBugs(
      tracker,
      () => service,
      host,
      PLATFORM,
      () => clock,
    );
    const red = { checks: { failed: ["ci"] } as never, headChecks: [check("ci", "failure")] };
    const keys: (string | null)[] = [];
    for (let i = 0; i <= MAX_LISTED_PRS; i++) {
      const n = 500 + i;
      const owner = await tracker.createTicket(
        project.id,
        { title: `App PR #${n}: Update platform files`, type: "chore" },
        "system",
      );
      keys.push(await bugs.red(project, REPO, update(n), owner, red));
    }
    const [bug, ...more] = await platformTickets();
    expect(more).toEqual([]);
    expect(new Set(keys)).toEqual(new Set([bug!.key]));
    const listed = bug!.body.split("\n").filter((l) => l.startsWith("PR: "));
    expect(listed).toHaveLength(MAX_LISTED_PRS);
    expect(bug!.body).toContain(url(500 + MAX_LISTED_PRS - 1));
    expect(bug!.body).not.toContain(url(500 + MAX_LISTED_PRS));
    const last = (await tickets()).find((t) =>
      t.title.startsWith(`App PR #${500 + MAX_LISTED_PRS}`),
    );
    expect(last?.blockedBy).toEqual([bug!.key]);
  });
});
