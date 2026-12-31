import {
  DEFAULT_ROUTING,
  InMemoryCodeHost,
  InMemoryRunStore,
  InMemoryWorkTracker,
  RoutingConfig,
  TaskEvalCase,
  type Run,
  type TicketOverrides,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FixTarget } from "./fix-prompt";
import { RunService } from "./runs";
import { WorkflowExecutor, buildOutput } from "./test-executor";

// AI-1507: a PR's first fix task runs on the fast tier, a later one on the tier its build ran on.

const REPO = {
  fullName: "albernhagen/andy-intelligence",
  defaultBranch: "main",
  private: false,
  url: "https://github.com/albernhagen/andy-intelligence",
};
const sha = (c: string) => c.repeat(40);
const PR = `${REPO.url}/pull/40`;

const sonnet = { tier: "fast", route: { model: "sonnet" } };
const opus = { tier: "strong", route: { model: "opus" } };

describe("fix task tier (AI-1507)", () => {
  let tracker: InMemoryWorkTracker;
  let host: InMemoryCodeHost;
  let runs: RunService;
  let projectId: string;

  const service = (building?: "strong") => {
    const config = RoutingConfig.parse({
      ...DEFAULT_ROUTING,
      groups: { ...DEFAULT_ROUTING.groups, ...(building ? { building } : {}) },
    });
    const routing = { getGlobal: async () => config, getProject: async () => null };
    const executor = new WorkflowExecutor(host);
    const store = new InMemoryRunStore();
    return new RunService(tracker, store, executor, undefined, null, null, null, routing);
  };

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    tracker = new InMemoryWorkTracker();
    host = new InMemoryCodeHost([REPO]);
    runs = service();
    projectId = (await tracker.createProject({ name: "AI", key: "AI", repos: [REPO.fullName] })).id;
    await tracker.updateProject(projectId, { buildEnabled: true, runsAtOnce: 4 });
  });

  const resize = (ticketId: string, size: "S" | "M") =>
    tracker.updateTicket(projectId, ticketId, { fields: { size, sizeReason: "resized" } }, "andy");

  async function report(run: Run, result: object) {
    await runs.context(run.id, run.executor!);
    await runs.report(run.id, run.executor!, {
      status: "succeeded",
      summary: null,
      tokensIn: 1,
      tokensOut: 1,
      costUsd: 0,
      ...result,
    });
  }

  async function readyTicket(size: "S" | "M") {
    const ticket = await tracker.createTicket(
      projectId,
      {
        type: "feature",
        title: "A ticket",
        body: "Andy can't see it.",
        acceptanceCriteria: ["WHEN Andy looks THE SYSTEM SHALL show it"],
        size,
        sizeReason: "sized",
      },
      "andy",
    );
    const stage = { to: "ready" as const, forced: false, reason: null };
    await tracker.updateTicket(projectId, ticket.id, { stage }, "andy");
    return ticket;
  }

  /** A ticket whose build task opened the PR, and what a fix task on that PR works on. */
  async function built(size: "S" | "M" = "M") {
    const ticket = await readyTicket(size);
    const build = await runs.start(projectId, ticket.id, "build");
    const branch = `agent/${ticket.key}/${build.id}`;
    await report(build, { output: buildOutput, branch, pullRequest: PR });
    const target = { buildRunId: build.id, pullRequest: PR, number: 40, branch, headSha: sha("a") };
    return { ticket, target };
  }

  const fix = (ticketId: string, target: FixTarget) =>
    runs.startFix(projectId, ticketId, target, [{ name: "ci", log: null }]);

  /** The PR's first fix task, which pushes a new head, then a second one on that head. */
  async function twoFixes(ticketId: string, target: FixTarget) {
    const first = await fix(ticketId, target);
    const output = {
      outcome: "fixed",
      summary: "Fixed it.",
      reason: "",
      verification: [{ command: "pnpm test", passed: true, output: "ok" }],
    };
    await report(first, { output, branch: target.branch, headSha: sha("b") });
    return [first, await fix(ticketId, { ...target, headSha: sha("b") })];
  }

  it("GivenAMediumTicketsPr_WhenItsFirstAndSecondFixStart_ThenFastThenTheBuildsTier", async () => {
    const { ticket, target } = await built();

    const [first, second] = await twoFixes(ticket.id, target);

    expect(first).toMatchObject(sonnet);
    expect(second).toMatchObject(opus);
  });

  it("GivenATicketResizedAfterItsBuild_WhenTheSecondFixStarts_ThenItRunsOnTheBuildsTier", async () => {
    const { ticket, target } = await built();
    await resize(ticket.id, "S");

    const [, second] = await twoFixes(ticket.id, target);

    expect(second).toMatchObject(opus);
  });

  it("GivenASessionsPr_WhenTheSecondFixStarts_ThenItRunsOnTheTicketsOwnTier", async () => {
    const ticket = await readyTicket("M");
    const target = {
      buildRunId: null,
      pullRequest: PR,
      number: 40,
      branch: "claude/thread-x",
      headSha: sha("a"),
    };

    const [first, second] = await twoFixes(ticket.id, target);

    expect(first).toMatchObject(sonnet);
    expect(second).toMatchObject(opus);
  });

  it("GivenATierPinSetAfterTheBuild_WhenTheSecondFixStarts_ThenItStillRunsOnTheBuildsTier", async () => {
    const { ticket, target } = await built();
    const overrides: TicketOverrides = { tier: "frontier" };
    await tracker.updateTicket(projectId, ticket.id, { fields: { overrides } }, "andy");

    const [first, second] = await twoFixes(ticket.id, target);

    expect(first).toMatchObject(sonnet);
    expect(second).toMatchObject(opus);
  });

  it("GivenAnUpdateFromMainWhoseChecksFailed_WhenItsFixStartsFirst_ThenItRunsOnTheBuildsTier", async () => {
    const { ticket, target } = await built();

    expect(await fix(ticket.id, { ...target, afterSync: "sync-1" })).toMatchObject(opus);
  });

  it("GivenAModelPinOnTheTicket_WhenTheFirstFixStarts_ThenThePinnedModelRuns", async () => {
    const { ticket, target } = await built("S");
    const overrides: TicketOverrides = { modelPin: DEFAULT_ROUTING.tiers.strong[0]! };
    await tracker.updateTicket(projectId, ticket.id, { fields: { overrides } }, "andy");

    expect((await fix(ticket.id, target)).route).toMatchObject({ model: "opus" });
  });

  it("GivenAMediumFixEvalCase_WhenItStarts_ThenItRunsAsAFirstFixDoes", async () => {
    const evalCase = TaskEvalCase.parse({
      id: "a-fix",
      step: "fix",
      project: "AI",
      why: "A lint failure.",
      baseSha: sha("a"),
      knownGoodSha: sha("b"),
      ticket: {
        key: "AI-424",
        title: "Show cost on tickets",
        body: "Body",
        acceptanceCriteria: ["The ticket page shall show its cost."],
        size: "M",
      },
      hiddenTests: [],
      fix: { pullRequest: 12, branch: "agent/x", failedChecks: [{ name: "ci", log: "TS2322" }] },
    });

    const run = await runs.startEvalCase("e1", evalCase, (await tracker.getProject(projectId))!);

    expect(run).toMatchObject(sonnet);
  });

  it("GivenBuildingSetToOneTier_WhenTheFirstFixStarts_ThenThatTierRuns", async () => {
    runs = service("strong");
    const { ticket, target } = await built("S");

    expect(await fix(ticket.id, target)).toMatchObject(opus);
  });
});
