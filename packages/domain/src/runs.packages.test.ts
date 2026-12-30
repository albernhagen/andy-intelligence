import {
  InMemoryCodeHost,
  InMemoryRunStore,
  InMemoryWorkTracker,
  PACKAGE_LIMITS,
  type PlanPackage,
  type Run,
  type Ticket,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { GitHubLimited } from "./errors";
import { needsYouAction, needsYouAdvice } from "./needs-you-reason";
import { RunService, STEP_LIMITS, type RunResult } from "./runs";
import { PACKAGE_JOB_MINUTES, packagesForStart } from "./runs/build-packages";
import { WorkflowExecutor, buildOutput } from "./test-executor";

/** AI-1437 (ADR-0707): a build that stops for npm packages starts again once, with them. */

const REPO = {
  fullName: "albernhagen/andy-intelligence",
  defaultBranch: "main",
  private: false,
  url: "https://github.com/albernhagen/andy-intelligence",
};
const NOW = new Date("2026-12-30T12:00:00.000Z");

const pkg = (name: string, over: Partial<PlanPackage> = {}): PlanPackage => ({
  name,
  kind: "dev",
  workspace: "apps/web",
  why: `The ticket needs ${name}.`,
  script: null,
  ...over,
});

/** A build's result that stopped for `names`, its plan placing `planned`. */
const stoppedFor = (names: string[], planned = names.map((n) => pkg(n))): Partial<RunResult> => ({
  output: {
    ...buildOutput,
    plan: { ...buildOutput.plan, packages: planned },
    neededPackages: names,
  },
});
const refused = (why: string): Partial<RunResult> => ({
  status: "failed",
  summary: null,
  output: undefined,
  executorError: `Couldn't add the npm packages, so no agent ran: ${why}`,
});

describe("RunService: npm packages a build stops for", () => {
  let tracker: InMemoryWorkTracker;
  let runs: InMemoryRunStore;
  let service: RunService;
  let projectId: string;
  let ticket: Ticket;

  const builds = () => runs.listForTicket(projectId, ticket.id);
  const latest = async () => (await builds())[0]!;
  const now = async () => (await tracker.getTicket(projectId, ticket.id))!;
  const report = async (run: Run, result: Partial<RunResult>) => {
    await service.context(run.id, run.executor!);
    return service.report(run.id, run.executor!, {
      status: "succeeded",
      summary: "done",
      output: buildOutput,
      tokensIn: 1,
      tokensOut: 1,
      costUsd: 0,
      ...result,
    });
  };
  const start = () => service.start(projectId, ticket.id, "build");
  const lastComment = async () =>
    (await tracker.listEvents(projectId, ticket.id)).map((e) => e.body ?? "").join("\n");

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    tracker = new InMemoryWorkTracker(() => NOW);
    // Each run a second later, so "newest first" is the order they started in.
    let tick = 0;
    runs = new InMemoryRunStore(() => new Date(NOW.getTime() + tick++ * 1000));
    const executor = new WorkflowExecutor(new InMemoryCodeHost([REPO]));
    service = new RunService(tracker, runs, executor, () => NOW);
    projectId = (await tracker.createProject({ name: "AI", key: "AI", repos: [REPO.fullName] })).id;
    await tracker.updateProject(projectId, { buildEnabled: true });
    const created = await tracker.createTicket(
      projectId,
      {
        type: "feature",
        title: "Browser tests",
        body: "None run.",
        acceptanceCriteria: ["WHEN CI runs THE SYSTEM SHALL run the browser tests"],
        size: "S",
        sizeReason: "one suite",
      },
      "andy",
    );
    ticket = await tracker.updateTicket(
      projectId,
      created.id,
      { stage: { to: "ready", forced: false, reason: null } },
      "andy",
    );
  });

  it("GivenABuildThatStopsForPackages_WhenItReports_ThenTheNextOneStartsWithThemAndNoFlag", async () => {
    const script = { name: "e2e", command: "playwright test" };
    const wanted = pkg("@playwright/test", { script });
    const first = await start();
    await report(first, stoppedFor(["@playwright/test"], [wanted, pkg("not-needed-now")]));

    expect(await runs.get(first.id)).toMatchObject({
      status: "failed",
      failure: { cause: "setup_failed", platform: false },
    });
    const again = await latest();
    expect(again).toMatchObject({ packages: [wanted], attempt: 1, status: "queued" });
    expect(again.id).not.toBe(first.id);
    expect((await now()).needsAttention).toBe(false);
    expect(await lastComment()).toContain(
      `The platform adds @playwright/test and starts the build again (${again.id})`,
    );
    // The job before the agent gets its own time, and the agent is told what is there.
    const minutes = (r: Run) => (Date.parse(r.deadline!) - NOW.getTime()) / 60_000;
    expect(minutes(again)).toBe(STEP_LIMITS.build.timeoutMinutes + PACKAGE_JOB_MINUTES);
    expect(minutes(first)).toBe(STEP_LIMITS.build.timeoutMinutes);
    expect(again.prompt).toContain("<added-packages>");
    expect(again.prompt).toContain("playwright test");
    const context = await service.context(again.id, again.executor!);
    expect(context.packages).toEqual([wanted]);
  });

  it("GivenABuildWithoutPackages_WhenItAsksForItsContext_ThenNoneAreNamed", async () => {
    const run = await start();
    expect(run.prompt).not.toContain("<added-packages>");
    expect(await service.context(run.id, run.executor!)).not.toHaveProperty("packages");
  });

  it("GivenTheSecondBuildStopsForMore_WhenItReports_ThenAndyIsAsked_AndHisStartAddsBoth", async () => {
    await report(await start(), stoppedFor(["a"]));
    await report(await latest(), stoppedFor(["b"]));

    expect(await builds()).toHaveLength(2);
    const flagged = await now();
    expect(flagged.needsAttention).toBe(true);
    expect(flagged.needsYouReason).toMatchObject({
      reason: expect.stringContaining("(b): the platform adds packages by itself once per build"),
    });
    expect(needsYouAction(needsYouAdvice(flagged)!, null)).toMatchObject({
      kind: "start",
      step: "build",
    });

    const third = await service.request(projectId, ticket.id, "build", "andy");
    expect(third.packages.map((p) => p.name)).toEqual(["a", "b"]);
  });

  it("GivenThePackageJobRefuses_WhenItReports_ThenNeedsYouHasItsReasonAndNothingRetries", async () => {
    await report(await start(), stoppedFor(["nope"]));
    await report(await latest(), refused("nope: ERR_PNPM_FETCH_404 Not Found - 404"));

    expect(await builds()).toHaveLength(2);
    const flagged = await now();
    expect(flagged).toMatchObject({
      needsAttention: true,
      needsYouReason: { reason: expect.stringContaining("nope: ERR_PNPM_FETCH_404") },
    });
    expect(await lastComment()).toContain("ERR_PNPM_FETCH_404");
    // Andy's start asks afresh and tells the agent why, so a bad name can't fail every start.
    const next = await service.request(projectId, ticket.id, "build", "andy");
    expect(next.packages).toEqual([]);
    expect(next.prompt).toContain("don't ask for that package again");
  });

  it("GivenABuildWithPackagesThatFails_WhenItIsRetried_ThenTheRetryKeepsThem", async () => {
    await report(await start(), stoppedFor(["a"]));
    await report(await latest(), { status: "failed", output: undefined, summary: "Stopped." });

    expect(await builds()).toHaveLength(3);
    expect(await latest()).toMatchObject({ attempt: 2, packages: [pkg("a")] });
  });

  it("GivenARequestThePlatformCantTake_WhenItReports_ThenTheTicketSaysWhyAndNothingStarts", async () => {
    await report(await start(), stoppedFor(["a"], []));
    expect(await builds()).toHaveLength(1);
    expect((await now()).needsYouReason).toMatchObject({
      reason: expect.stringContaining("its plan doesn't say where a goes and why"),
    });
  });

  it("GivenANameThatIsntARegistryNameOrTooMany_WhenItReports_ThenTheResultIsRejectedOnTheTicket", async () => {
    const many = Array.from({ length: PACKAGE_LIMITS.maxPackages + 1 }, (_, i) => `p${i}`);
    for (const names of [["git+https://x.test/y"], many]) {
      await report(await service.request(projectId, ticket.id, "build", "andy"), stoppedFor(names));
      expect((await now()).needsYouReason).toMatchObject({
        reason: expect.stringMatching(/^Its result was rejected \((plan\.packages|neededPackages)/),
      });
    }
    expect(await builds()).toHaveLength(2);
  });

  it("GivenMoreThanTheCapOverTwoBuilds_WhenItReports_ThenTheTicketNamesTheCap", async () => {
    await report(await start(), stoppedFor(["a", "b", "c"]));
    await report(await latest(), stoppedFor(["d", "e", "f"]));
    expect((await now()).needsYouReason).toMatchObject({
      reason: expect.stringContaining("6 packages for one ticket and the cap is 5"),
    });
    expect((await service.request(projectId, ticket.id, "build", "andy")).packages).toHaveLength(3);
  });

  it("GivenGitHubsLimitIsUsedUp_WhenItReports_ThenTheStartIsQueuedNotFlagged", async () => {
    const first = await start();
    const limited = new GitHubLimited(new Date(NOW.getTime() + 60_000));
    vi.spyOn(service, "start").mockRejectedValueOnce(limited);
    await report(first, stoppedFor(["a"]));
    expect(await now()).toMatchObject({ queuedStep: "build", needsAttention: false });
    vi.restoreAllMocks();
    vi.spyOn(console, "log").mockImplementation(() => {});
    expect((await start()).packages).toEqual([pkg("a")]);
  });

  it("GivenTheStartIsRefused_WhenItReports_ThenTheTicketIsFlaggedWithBothReasons", async () => {
    const first = await start();
    await tracker.updateProject(projectId, { buildEnabled: false });
    await report(first, stoppedFor(["a"]));
    expect((await now()).needsYouReason).toMatchObject({
      reason: expect.stringMatching(/\(a\): the build couldn't start again.*builds are off/),
    });
  });

  it("GivenABuildWhosePrMerged_WhenAnotherStarts_ThenItGetsNoPackages", () => {
    const run = { packages: [pkg("a")], neededPackages: [], plan: null, error: null };
    expect(packagesForStart(undefined)).toEqual([]);
    expect(packagesForStart({ ...run, outcome: null })).toEqual([pkg("a")]);
    for (const outcome of ["merged_clean", "reworked"] as const)
      expect(packagesForStart({ ...run, outcome })).toEqual([]);
  });
});
