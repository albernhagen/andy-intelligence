import {
  InMemoryCodeHost,
  InMemoryRunStore,
  InMemoryWorkTracker,
  WorkTrackerError,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { branchFor } from "./builds";
import { RunService } from "./runs";
import { UNRUN_TICKETS_OPEN_MAX, UNRUN_TICKETS_WEEK_MAX } from "./runs/unrun-checks";
import { WorkflowExecutor, buildOutput } from "./test-executor";

const REPO = {
  fullName: "albernhagen/medi",
  defaultBranch: "main",
  private: false,
  url: "https://github.com/albernhagen/medi",
};
const NOW = new Date("2027-01-01T12:00:00.000Z");
const WORKFLOW = ".github/workflows/ci-project.yml";

const lint = { command: "pnpm lint", kind: "command", reason: "Prettier can't read CODEOWNERS" };
const staticcheck = {
  command: "make staticcheck",
  kind: "command",
  reason: "The pinned Go tool can't be downloaded",
};

describe("AI-1557: checks a build couldn't run", () => {
  let tracker: InMemoryWorkTracker;
  let service: RunService;
  let host: InMemoryCodeHost;
  let projectId: string;

  /** A PR workflow whose one job runs `commands` (JSON is YAML, so the test needs no parser). */
  const ciRuns = (...commands: string[]) =>
    host.files.set(
      WORKFLOW,
      JSON.stringify({
        on: ["pull_request"],
        jobs: { go: { steps: commands.map((run) => ({ run })) } },
      }),
    );

  /** One build, started and reported with `output` added to a valid result. */
  const build = async (title: string, output: object, pr: number, of?: { id: string }) => {
    const t =
      of ??
      (await tracker.createTicket(
        projectId,
        {
          type: "feature",
          title,
          body: "Andy can't see it.",
          acceptanceCriteria: ["WHEN Andy opens it THE SYSTEM SHALL show it"],
          size: "S",
          sizeReason: "one screen",
        },
        "andy",
      ));
    const source = await tracker.updateTicket(
      projectId,
      t.id,
      { stage: { to: "ready", forced: false, reason: null } },
      "andy",
    );
    const run = await service.start(projectId, source.id, "build");
    await service.context(run.id, run.executor!);
    await service.report(run.id, run.executor!, {
      status: "succeeded",
      summary: "done",
      output: { ...buildOutput, ...output },
      tokensIn: 1,
      tokensOut: 1,
      costUsd: 0,
      branch: branchFor(source.key, run.id),
      pullRequest: `${REPO.url}/pull/${pr}`,
    });
    const comment = (await tracker.listEvents(projectId, source.id)).at(-1)!.body!;
    return { source, comment };
  };
  const filed = async () =>
    (await tracker.listTickets(projectId)).filter(
      (t) => !t.archived && t.body.includes("**CI never runs:**"),
    );

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    tracker = new InMemoryWorkTracker(() => NOW);
    host = new InMemoryCodeHost([REPO]);
    const targets = ["staticcheck", "deploy", ...Array.from({ length: 8 }, (_, i) => `check-${i}`)];
    host.files.set("Makefile", targets.map((t) => `${t}:\n`).join(""));
    host.files.set("package.json", JSON.stringify({ scripts: { release: "semantic-release" } }));
    service = new RunService(
      tracker,
      new InMemoryRunStore(() => NOW),
      new WorkflowExecutor(host),
      () => NOW,
      null,
      null,
      host,
    );
    service.setCiReader({ parseYaml: JSON.parse, platformRepo: "albernhagen/andy-intelligence" });
    projectId = (await tracker.createProject({ name: "MEDI", key: "MEDI", repos: [REPO.fullName] }))
      .id;
    await tracker.updateProject(projectId, { buildEnabled: true });
  });

  it("GivenACheckTheProjectsCiRuns_WhenTheBuildReports_ThenNoTicketIsFiled", async () => {
    ciRuns("pnpm install", "pnpm run --if-present lint");
    const { comment } = await build("Board", { unrunChecks: [lint] }, 1);
    expect(await filed()).toEqual([]);
    expect(comment).not.toContain("Not run in the build");
  });

  it("GivenTwoBuildsWithTheSameCheckNoCiJobRuns_WhenBothReport_ThenOneTicketInUpNextListsBothPrs", async () => {
    ciRuns("go test ./...");
    const first = await build("Board", { unrunChecks: [staticcheck] }, 1);
    const second = await build(
      "Feed",
      { unrunChecks: [{ ...staticcheck, command: "`make  staticcheck`" }] },
      2,
    );
    const tickets = await filed();
    expect(tickets).toHaveLength(1);
    const [made] = tickets;
    expect(made).toMatchObject({
      title: "CI never runs: make staticcheck",
      stage: "backlog",
      needsAttention: false,
    });
    expect(made!.upNextRank).not.toBeNull();
    for (const text of [
      `${REPO.url}/pull/1`,
      `${REPO.url}/pull/2`,
      first.source.key,
      second.source.key,
    ]) {
      expect(made!.body).toContain(text);
    }
    expect(second.comment).toContain(made!.key);
    // It goes to Up next, so the agent's free text stays out of it.
    expect(made!.body).not.toContain(staticcheck.reason);
  });

  it("GivenTwoBrowserLooksInDifferentWords_WhenBothReport_ThenOneTicketForTheKind", async () => {
    ciRuns("go test ./...");
    const look = (command: string) => ({ command, kind: "browser", reason: "No browser" });
    await build("Board", { unrunChecks: [look("Open /board at 360 px")] }, 1);
    await build("Feed", { unrunChecks: [look("Look at the feed page")] }, 2);
    expect((await filed()).map((t) => t.title)).toEqual(["CI never runs: browser look"]);
  });

  it("GivenALiveSourceNoCiJobRuns_WhenTheBuildReports_ThenOnlyTheCommentNamesIt", async () => {
    ciRuns("go test ./...");
    const live = { command: "Read the real billing export", kind: "live_source", reason: "" };
    const { comment } = await build("Board", { unrunChecks: [live, staticcheck] }, 1);
    expect((await filed()).map((t) => t.title)).toEqual(["CI never runs: make staticcheck"]);
    expect(comment).toContain("- live source: it needs an outside service");
  });

  it("GivenTwoReportsAtTheSameMoment_WhenBothFile_ThenOneTicketStaysAndListsBothPrs", async () => {
    ciRuns("go test ./...");
    // Each create waits for the other, so neither build sees the other's ticket before filing.
    const create = tracker.createTicket.bind(tracker);
    const waiting: (() => void)[] = [];
    vi.spyOn(tracker, "createTicket").mockImplementation(async (...args) => {
      if (args[1].title.startsWith("CI never runs")) {
        await new Promise<void>((go) => {
          waiting.push(go);
          if (waiting.length === 2) for (const resume of waiting) resume();
        });
      }
      return create(...args);
    });
    await Promise.all([
      build("Board", { unrunChecks: [staticcheck] }, 1),
      build("Feed", { unrunChecks: [staticcheck] }, 2),
    ]);
    const tickets = await filed();
    expect(tickets).toHaveLength(1);
    expect(tickets[0]!.body).toContain("/pull/1");
    expect(tickets[0]!.body).toContain("/pull/2");
    // Both filed; the newer one was withdrawn, never in Up next.
    const withdrawn = (await tracker.listTickets(projectId)).filter((t) => t.archived);
    expect(withdrawn).toHaveLength(1);
    expect(withdrawn[0]).toMatchObject({ stage: "cancelled", upNextRank: null });
  });

  it("GivenTheStandingTicketWasCancelled_WhenTheCheckRepeats_ThenItIsNotFiledAgain", async () => {
    ciRuns("go test ./...");
    await build("Board", { unrunChecks: [staticcheck] }, 1);
    const [made] = await filed();
    await tracker.updateTicket(
      projectId,
      made!.id,
      { stage: { to: "cancelled", forced: false, reason: "not worth it" } },
      "andy",
    );
    const { comment } = await build("Feed", { unrunChecks: [staticcheck] }, 2);
    expect(await filed()).toHaveLength(1);
    expect(comment).toContain(`${made!.key} is closed`);
  });

  it("GivenCiThatCantBeRead_WhenTheBuildReports_ThenNothingIsFiledAndTheCommentSaysSo", async () => {
    host.files.set(WORKFLOW, "not yaml");
    const { comment } = await build("Board", { unrunChecks: [staticcheck] }, 1);
    expect(await filed()).toEqual([]);
    expect(comment).toContain("make staticcheck");
    expect(comment).toContain("couldn't tell");
  });

  it("GivenMoreKindsThanTheCap_WhenTheyReport_ThenOpenTicketsStayAtTheCap", async () => {
    ciRuns("go test ./...");
    const unrunChecks = Array.from({ length: UNRUN_TICKETS_OPEN_MAX + 2 }, (_, i) => ({
      command: `make check-${i}`,
      kind: "command",
      reason: "",
    }));
    const { comment } = await build("Board", { unrunChecks }, 1);
    expect(await filed()).toHaveLength(UNRUN_TICKETS_OPEN_MAX);
    expect(comment).toContain(`make check-${UNRUN_TICKETS_OPEN_MAX + 1}`);
  });

  it("GivenTheRankWriteFailed_WhenTheCheckRepeats_ThenTheTicketReachesUpNext", async () => {
    ciRuns("go test ./...");
    const update = tracker.updateTicket.bind(tracker);
    let failed = false;
    vi.spyOn(tracker, "updateTicket").mockImplementation(async (...args) => {
      if (!failed && args[2].fields?.upNextRank) {
        failed = true;
        throw new Error("write failed");
      }
      return update(...args);
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
    await build("Board", { unrunChecks: [staticcheck] }, 1);
    expect((await filed())[0]).toMatchObject({ upNextRank: null });
    await build("Feed", { unrunChecks: [staticcheck] }, 2);
    const [made, ...others] = await filed();
    expect(others).toEqual([]);
    expect(made!.upNextRank).not.toBeNull();
    expect(made!.body).not.toContain("Not in Up next yet");
    expect(made!.body).toContain("/pull/2");
  });

  it("GivenAnotherWriteDuringTheRanking_WhenTheTicketIsQueued_ThenTheRankIsRetried", async () => {
    ciRuns("go test ./...");
    const update = tracker.updateTicket.bind(tracker);
    let conflicted = false;
    vi.spyOn(tracker, "updateTicket").mockImplementation(async (...args) => {
      if (!conflicted && args[2].fields?.upNextRank) {
        conflicted = true;
        throw new WorkTrackerError("conflict", "the ticket changed");
      }
      return update(...args);
    });
    await build("Board", { unrunChecks: [staticcheck] }, 1);
    expect((await filed())[0]!.upNextRank).not.toBeNull();
  });

  it("GivenAQueuedTicketAndyMovedToIdeas_WhenTheCheckRepeats_ThenItStaysInIdeas", async () => {
    ciRuns("go test ./...");
    await build("Board", { unrunChecks: [staticcheck] }, 1);
    const [made] = await filed();
    await tracker.updateTicket(
      projectId,
      made!.id,
      { fields: { upNextRank: null, upNextAt: null } },
      "andy",
    );
    await build("Feed", { unrunChecks: [staticcheck] }, 2);
    expect((await filed())[0]).toMatchObject({ upNextRank: null });
  });

  it("GivenAWeekOfFiledAndClosedTickets_WhenANewCheckRepeats_ThenNoMoreAreFiled", async () => {
    ciRuns("go test ./...");
    for (let i = 0; i < UNRUN_TICKETS_WEEK_MAX; i++) {
      await build(`B${i}`, { unrunChecks: [{ ...staticcheck, command: `make check-${i}` }] }, i);
    }
    for (const t of await filed()) {
      await tracker.updateTicket(
        projectId,
        t.id,
        { stage: { to: "cancelled", forced: false, reason: "no" } },
        "andy",
      );
    }
    const { comment } = await build("Feed", { unrunChecks: [staticcheck] }, 9);
    expect(await filed()).toHaveLength(UNRUN_TICKETS_WEEK_MAX);
    expect(comment).toContain("in the last 7 days");
  });

  it("GivenTheBuildOfAStandingTicket_WhenItCantRunAnotherCheck_ThenNothingIsFiled", async () => {
    ciRuns("go test ./...");
    await build("Board", { unrunChecks: [staticcheck] }, 1);
    const [made] = await filed();
    // What refine would add before it can be built.
    await tracker.updateTicket(
      projectId,
      made!.id,
      { fields: { size: "S", sizeReason: "one job" } },
      "andy",
    );
    const other = { ...staticcheck, command: "make check-0" };
    const { comment } = await build("", { unrunChecks: [other] }, 2, made);
    expect(await filed()).toHaveLength(1);
    expect(comment).toContain("Not filed");
  });

  it("GivenManyChecks_WhenTheyReport_ThenTheTicketListIsNotReadOncePerCheck", async () => {
    ciRuns("go test ./...");
    const unrunChecks = Array.from({ length: 8 }, (_, i) => ({
      command: `make check-${i}`,
      kind: "command",
      reason: "",
    }));
    const list = vi.spyOn(tracker, "listTickets");
    await build("Board", { unrunChecks }, 1);
    // One for the report, and two for each ticket filed (the race check and the rank).
    expect(list.mock.calls.length).toBeLessThanOrEqual(2 + 2 * UNRUN_TICKETS_OPEN_MAX);
  });

  it("GivenDeployAndReleaseOnTheDefaultBranch_WhenABuildReportsThemUnrun_ThenNoneReachesUpNext", async () => {
    ciRuns("go test ./...");
    const unrunChecks = ["make deploy", "pnpm release", "pnpm run release"].map((command) => ({
      command,
      kind: "command",
      reason: "",
    }));
    const { source, comment } = await build("Board", { unrunChecks }, 1);
    const others = (await tracker.listTickets(projectId)).filter((t) => t.id !== source.id);
    expect(others).toEqual([]);
    expect(comment).toContain("- make deploy:");
    expect(comment).toContain("- pnpm release:");
    expect(comment).toContain("nothing was filed");
  });

  it("GivenOneOfTheProjectsOwnCheckCommands_WhenNoCiJobRunsIt_ThenItsTicketIsFiled", async () => {
    ciRuns("go test ./...");
    await tracker.updateProject(projectId, { checkCommands: ["node scripts/verify.mjs"] });
    const own = { command: "node scripts/verify.mjs", kind: "command", reason: "" };
    await build("Board", { unrunChecks: [own] }, 1);
    expect((await filed()).map((t) => t.title)).toEqual(["CI never runs: node scripts/verify.mjs"]);
  });
});
