import {
  InMemoryCodeHost,
  InMemoryRunStore,
  InMemoryWorkTracker,
  type Run,
  type RunPackagesRequest,
  type Ticket,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AppPrTickets } from "./app-pr-tickets";
import { BuildDispatcher } from "./build-dispatch";
import { routineChoice, routineContext } from "./autopilot-routine";
import { DomainError } from "./errors";
import { adviceLine, needsYouAction, needsYouAdvice } from "./needs-you-reason";
import { MAX_BUILD_RUNS_PER_TICKET } from "./builds";
import { PackagesPrs, addsPackageScript, isPackagesBranch } from "./packages-prs";
import { RunService } from "./runs";
import { WorkflowExecutor, buildOutput } from "./test-executor";
import { TicketService } from "./tickets";

const REPO = {
  fullName: "albernhagen/andy-intelligence",
  defaultBranch: "main",
  private: false,
  url: "https://github.com/albernhagen/andy-intelligence",
};
const NOW = new Date("2026-12-30T12:00:00.000Z");
const manifest = (dependencies: object) => JSON.stringify({ name: "web", dependencies });
const request: RunPackagesRequest = {
  baseSha: "a".repeat(40),
  files: [
    { path: "package.json", content: manifest({ zod: "4.1.2" }) },
    {
      path: "pnpm-lock.yaml",
      content: "packages:\n\n  zod@4.1.2:\n    resolution: {integrity: sha512-aa==}\n",
    },
  ],
};
const stopped = {
  ...buildOutput,
  neededPackages: ["zod"],
  plan: {
    ...buildOutput.plan,
    packages: [{ name: "zod", kind: "runtime", workspace: ".", why: "Parses input." }],
  },
};

describe("a build that needs packages (AI-1435)", () => {
  let tracker: InMemoryWorkTracker;
  let host: InMemoryCodeHost;
  let runs: InMemoryRunStore;
  let service: RunService;
  let packages: PackagesPrs;
  let projectId: string;
  let clock: Date;

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    tracker = new InMemoryWorkTracker(() => NOW);
    host = new InMemoryCodeHost([REPO]);
    host.files.set("package.json", manifest({}));
    clock = NOW;
    runs = new InMemoryRunStore(() => clock);
    service = new RunService(tracker, runs, new WorkflowExecutor(host), () => NOW);
    projectId = (await tracker.createProject({ name: "AI", key: "AI", repos: [REPO.fullName] })).id;
    await tracker.updateProject(projectId, { buildEnabled: true });
    // As the connection opens every App PR: its owner ticket first, whose key leads the title.
    const propose = host.proposePackages.bind(host);
    const tickets = new TicketService(
      tracker,
      null,
      async () => {},
      () => NOW,
    );
    const owners = new AppPrTickets(tracker, () => tickets);
    vi.spyOn(host, "proposePackages").mockImplementation((repo, proposal) =>
      owners.open(repo, proposal, (keyed) => propose(repo, keyed)),
    );
    packages = new PackagesPrs(host, tracker, runs, service, () => NOW);
    service.setPackagesPrs(packages);
  });

  const started = async () => {
    const t = await tracker.createTicket(
      projectId,
      {
        type: "chore",
        title: "Parse input",
        body: "Parse it.",
        acceptanceCriteria: ["WHEN input arrives THE SYSTEM SHALL parse it"],
        size: "S",
        sizeReason: "small",
      },
      "andy",
    );
    const ticket = await tracker.updateTicket(
      projectId,
      t.id,
      { stage: { to: "ready", forced: true, reason: null } },
      "andy",
    );
    const run = await service.start(projectId, ticket.id, "build");
    await service.context(run.id, run.executor!);
    return { ticket, run };
  };
  const report = (run: Run, output: object = stopped) =>
    service.report(run.id, run.executor!, {
      status: "succeeded",
      summary: "stopped",
      output,
      tokensIn: 1,
      tokensOut: 1,
      costUsd: 0,
      branch: null,
      pullRequest: null,
    });
  const now = async (t: Ticket) => (await tracker.getTicket(projectId, t.id))!;
  const builds = (t: Ticket) => runs.listForTicket(projectId, t.id, "build");
  /** `n` build tasks of the ticket that ended an hour ago, with or without a packages PR. */
  const earlier = async (run: Run, n: number, packagesPr: boolean) => {
    clock = new Date(NOW.getTime() - 3_600_000);
    for (let i = 0; i < n; i++) {
      const old = await runs.create({
        projectId,
        ticketId: run.ticketId,
        step: "build",
        route: run.route,
        tier: run.tier,
        deadline: null,
      });
      const pullRequest = {
        number: 90 + i,
        url: REPO.url,
        ticket: "AI-9",
        packages: [],
        goModules: [],
      };
      await runs.update(
        old.id,
        {
          status: "failed",
          executor: run.executor,
          ...(packagesPr
            ? { packagesRequest: { at: clock.toISOString(), pullRequest, note: null } }
            : {}),
        },
        ["queued"],
      );
    }
    clock = NOW;
  };
  const waiting = async () => {
    const { ticket, run } = await started();
    expect(await service.requestPackages(run.id, run.executor!, request)).toBe(true);
    await report(run);
    const pr = (await runs.get(run.id))!.packagesRequest!.pullRequest!;
    const owner = (await tracker.getTicketByKey(projectId, pr.ticket))!;
    return { ticket, run, pr, owner };
  };
  const end = async (owner: Ticket, to: "done" | "cancelled") =>
    tracker.updateTicket(
      projectId,
      owner.id,
      { stage: { to, forced: true, reason: null } },
      "system",
    );

  it("GivenResolvedPackages_WhenTheBuildReports_ThenAPrOpensAndTheTicketWaitsOnItUnflagged", async () => {
    const { ticket, run, pr, owner } = await waiting();
    const [proposed] = host.packagesProposals;
    expect(proposed!.proposal).toMatchObject({
      baseSha: "a".repeat(40),
      title: `${owner.key}: Add zod`,
      files: request.files,
    });
    // The stopped ticket's key would make this that ticket's own PR.
    expect(proposed!.proposal.branch).toMatch(/^packages\/[a-z0-9]+$/);
    expect(proposed!.proposal.body.split("\n")[0]).not.toContain(ticket.key);
    expect(proposed!.proposal.body).toContain("- `zod` 4.1.2, a runtime package of the root");
    expect(pr.packages).toEqual([
      { name: "zod", version: "4.1.2", kind: "runtime", workspace: "." },
    ]);
    expect(await now(ticket)).toMatchObject({
      stage: "ready",
      needsAttention: false,
      blockedBy: [owner.key],
    });
    expect((await runs.get(run.id))!.status).toBe("failed");
    expect(await builds(ticket)).toHaveLength(1);
    const comment = (await tracker.listEvents(projectId, ticket.id)).findLast(
      (e) => e.kind === "comment",
    );
    expect(comment!.body).toContain(`PR #${pr.number} adds them (${owner.key})`);
    expect(comment!.body).not.toContain("Needs you");
  });

  it("GivenAScriptWithThePackage_WhenThePrOpens_ThenItsBranchKeepsItForAndyAndTheTicketSaysSo", async () => {
    // AI-1455 (ADR-0732): the merge check reads the branch.
    const { ticket, run } = await started();
    const content = JSON.stringify({
      name: "web",
      scripts: { e2e: "playwright test" },
      dependencies: { zod: "4.1.2" },
    });
    await service.requestPackages(run.id, run.executor!, {
      ...request,
      files: [{ path: "package.json", content }, request.files[1]!],
    });
    await report(run);
    const { proposal } = host.packagesProposals[0]!;
    expect(proposal.branch).toMatch(/^packages\/scripts\/[a-z0-9]+$/);
    expect(isPackagesBranch(proposal.branch) && addsPackageScript(proposal.branch)).toBe(true);
    expect(proposal.body).toContain("- Script `e2e` of the root: `playwright test`");
    expect(proposal.body).toContain("it never merges on its own");
    expect((await runs.get(run.id))!.packagesRequest!.pullRequest!.scripts).toEqual([
      { name: "e2e", command: "playwright test", workspace: "." },
    ]);
    const comments = (await tracker.listEvents(projectId, ticket.id)).map((e) => e.body ?? "");
    expect(comments.join()).toContain(
      "adds the package.json script e2e, so it waits for Andy to merge it",
    );
    expect(await now(ticket)).toMatchObject({ stage: "ready", needsAttention: false });
  });

  it("GivenAScriptThePlatformRefuses_WhenTheBuildReports_ThenTheTicketSaysWhy", async () => {
    const { ticket, run } = await started();
    const error = 'package.json already has a script "test", and the platform changes none';
    await service.requestPackages(run.id, run.executor!, { error });
    // A hook's name still parses in the result, so the reason isn't lost to a rejected result.
    const script = { name: "postinstall", command: "x" };
    const plan = { ...stopped.plan, packages: [{ ...stopped.plan.packages[0]!, script }] };
    await service.report(run.id, run.executor!, {
      status: "succeeded",
      summary: "stopped",
      output: { ...stopped, plan },
      tokensIn: 1,
      tokensOut: 1,
      costUsd: 0,
      branch: null,
      pullRequest: null,
    });
    const comments = (await tracker.listEvents(projectId, ticket.id)).map((e) => e.body ?? "");
    expect(comments.join()).toContain(`The platform couldn't add them: ${error}`);
    expect((await now(ticket)).needsAttention).toBe(true);
  });

  it("GivenThePrMerged_WhenSettled_ThenTheBuildStartsAgainOnceByItself", async () => {
    const { ticket, owner, pr } = await waiting();
    await packages.settled(await end(owner, "done"), pr.number, "merged");
    await packages.settled(owner, pr.number, "merged");
    expect(await builds(ticket)).toHaveLength(2);
    expect(await now(ticket)).toMatchObject({ stage: "in_progress", needsAttention: false });
  });

  it("GivenEarlierBuildsStoppedForPackages_WhenThePrMerges_ThenTheBuildStillStartsAgain", async () => {
    const { ticket, run, owner, pr } = await waiting();
    await earlier(run, 2, true);
    await earlier(run, 1, false);
    await packages.settled(await end(owner, "done"), pr.number, "merged");
    expect(await builds(ticket)).toHaveLength(5);
    expect(await now(ticket)).toMatchObject({ stage: "in_progress", needsAttention: false });
  });

  it("GivenAutoBuild_WhenTheDispatcherSeesTheMergeFirst_ThenPackageStopsDoNotCount", async () => {
    await tracker.updateProject(projectId, { autoBuild: true });
    const { ticket, run, owner } = await waiting();
    await earlier(run, MAX_BUILD_RUNS_PER_TICKET - 1, false);
    await end(owner, "done");
    await new BuildDispatcher(tracker, runs, service, () => NOW).next(projectId);
    expect(await builds(ticket)).toHaveLength(MAX_BUILD_RUNS_PER_TICKET + 1);
    expect(await now(ticket)).toMatchObject({ stage: "in_progress", needsAttention: false });
  });

  it("GivenTheBuildLimitReached_WhenThePrMerges_ThenTheRowNamesTheLimit", async () => {
    const { ticket, run, owner, pr } = await waiting();
    await earlier(run, MAX_BUILD_RUNS_PER_TICKET, false);
    await packages.settled(await end(owner, "done"), pr.number, "merged");
    expect(await builds(ticket)).toHaveLength(MAX_BUILD_RUNS_PER_TICKET + 1);
    const flagged = await now(ticket);
    expect(flagged).toMatchObject({
      needsAttention: true,
      needsYouReason: { cause: "build_cap" },
    });
    const advice = needsYouAdvice(flagged)!;
    expect(adviceLine(advice)).toBe("The ticket reached its build limit");
    expect(`${advice.reason} ${advice.nextStep}`).not.toContain("GitHub refused");
    expect(advice.reason).toContain(`${MAX_BUILD_RUNS_PER_TICKET} per ticket`);
  });

  it("GivenThePrMergedBeforeTheReport_WhenTheBuildReports_ThenItStartsAgain", async () => {
    const { ticket, run } = await started();
    await service.requestPackages(run.id, run.executor!, request);
    const pr = (await runs.get(run.id))!.packagesRequest!.pullRequest!;
    await end((await tracker.getTicketByKey(projectId, pr.ticket))!, "done");
    await report(run);
    expect(await builds(ticket)).toHaveLength(2);
    expect((await now(ticket)).needsAttention).toBe(false);
  });

  it("GivenThePrClosedUnmerged_WhenSettled_ThenAndyIsAskedAndNoBuildStarts", async () => {
    const { ticket, owner, pr } = await waiting();
    await packages.settled(await end(owner, "cancelled"), pr.number, "closed");
    expect(await builds(ticket)).toHaveLength(1);
    expect(await now(ticket)).toMatchObject({
      needsAttention: true,
      blockedBy: [],
      needsYouReason: { cause: "pr_closed" },
    });
  });

  it("GivenThePrConflicts_WhenSettled_ThenTheBuildStartsAgainToAskOnceMore", async () => {
    const { ticket, owner, pr } = await waiting();
    await packages.settled(owner, pr.number, "outdated");
    // The close that follows finds nothing left to hand back.
    await packages.settled(await end(owner, "cancelled"), pr.number, "closed");
    expect(await builds(ticket)).toHaveLength(2);
    expect(await now(ticket)).toMatchObject({ needsAttention: false, blockedBy: [] });
  });

  it("GivenNoSlotOrStartRefused_WhenThePrMerges_ThenAndyIsToldWhy", async () => {
    const { ticket, owner, pr } = await waiting();
    await tracker.updateProject(projectId, { buildEnabled: false });
    await packages.settled(await end(owner, "done"), pr.number, "merged");
    expect(await now(ticket)).toMatchObject({
      needsAttention: true,
      needsYouReason: { cause: "start_failed", start: { refusedBy: "builds_off" } },
    });
  });

  it.each([
    ["AStoreError", new Error("14 UNAVAILABLE")],
    ["AnErrorCodeWithNoRule", new DomainError("run_finished", "the task already ended")],
  ])("GivenTheRestartHits%s_WhenThePrMerges_ThenItCanBeStartedAgain", async (_, err) => {
    const { ticket, owner, pr } = await waiting();
    vi.spyOn(service, "resumeBuild").mockRejectedValue(err);
    await packages.settled(await end(owner, "done"), pr.number, "merged");
    const flagged = await now(ticket);
    const advice = needsYouAdvice(flagged)!;
    expect(needsYouAction(advice, null)).toMatchObject({ kind: "start", step: "build" });
    expect(advice.reason).toContain(err.message);
    const inTwoHours = new Date(NOW.getTime() + 2 * 3_600_000);
    expect(routineChoice(flagged, routineContext(null, inTwoHours))).toMatchObject({
      act: true,
      kind: "retry_start",
      step: "build",
    });
  });

  describe("Go modules (AI-1474)", () => {
    const oauth2 = { module: "golang.org/x/oauth2", dir: "svc" };
    const goMod = "module example.com/svc\n\ngo 1.24.0\n\nrequire golang.org/x/text v0.14.0\n";
    const hash = `h1:${"a".repeat(43)}=`;
    const sums = (module: string, version: string) =>
      `${module} ${version} ${hash}\n${module} ${version}/go.mod ${hash}\n`;
    const goSum = sums("golang.org/x/text", "v0.14.0");
    const goFiles = [
      {
        path: "svc/go.mod",
        content: `${goMod.replace("v0.14.0", "v0.21.0")}\nrequire golang.org/x/oauth2 v0.24.0 // indirect\n`,
      },
      {
        path: "svc/go.sum",
        content: goSum + sums("golang.org/x/text", "v0.21.0") + sums(oauth2.module, "v0.24.0"),
      },
    ];
    const goRequest = { baseSha: "a".repeat(40), goModules: [oauth2], goFiles };
    const stoppedForGo = { ...buildOutput, neededGoModules: [oauth2] };
    beforeEach(() => {
      host.files.set("svc/go.mod", goMod);
      host.files.set("svc/go.sum", goSum);
    });

    it("GivenABuildThatNeedsOne_WhenItsPrMerges_ThenTheBuildStartsAgain", async () => {
      const { ticket, run } = await started();
      expect(await service.requestPackages(run.id, run.executor!, goRequest)).toBe(true);
      await report(run, stoppedForGo);
      const stored = (await runs.get(run.id))!;
      expect(stored.neededGoModules).toEqual([oauth2]);
      expect(stored.error).toContain("needs packages the repo doesn't have (golang.org/x/oauth2)");
      const pr = stored.packagesRequest!.pullRequest!;
      expect(pr).toMatchObject({ packages: [], goModules: [{ ...oauth2, version: "v0.24.0" }] });
      const { proposal } = host.packagesProposals[0]!;
      expect(proposal.files).toEqual(goFiles);
      expect(proposal.title).toBe(`${pr.ticket}: Add golang.org/x/oauth2`);
      expect(proposal.branch).toMatch(/^packages\/[a-z0-9]+$/);
      expect(proposal.body).toContain("`golang.org/x/text` from v0.14.0 to v0.21.0");
      expect(await now(ticket)).toMatchObject({ needsAttention: false, blockedBy: [pr.ticket] });
      const comment = (await tracker.listEvents(projectId, ticket.id)).findLast(
        (e) => e.kind === "comment",
      );
      expect(comment!.body).toContain("golang.org/x/oauth2 v0.24.0");
      expect(comment!.body).toContain("waits for Andy if it raises a version");

      const owner = (await tracker.getTicketByKey(projectId, pr.ticket))!;
      await packages.settled(await end(owner, "done"), pr.number, "merged");
      expect(await builds(ticket)).toHaveLength(2);
      expect(await now(ticket)).toMatchObject({ stage: "in_progress", needsAttention: false });
    });

    it("GivenAModuleThatCantBeAdded_WhenTheBuildReports_ThenAndyIsAskedWithTheReason", async () => {
      const { ticket, run } = await started();
      const error = "golang.org/x/oauth2 has no version at least 7 days old";
      expect(await service.requestPackages(run.id, run.executor!, { error })).toBe(false);
      await report(run, stoppedForGo);
      expect((await runs.get(run.id))!.error).toContain(`couldn't add them: ${error}.`);
      expect((await now(ticket)).needsAttention).toBe(true);
    });

    it("GivenAGoModWithAReplace_WhenRequested_ThenNoPrOpensAndTheReasonIsKept", async () => {
      const { run } = await started();
      const [mod, sum] = goFiles;
      const content = `${mod!.content}\nreplace golang.org/x/text => evil.example/x v1.0.0\n`;
      const changed = { ...goRequest, goFiles: [{ ...mod!, content }, sum!] };
      expect(await service.requestPackages(run.id, run.executor!, changed)).toBe(false);
      expect(host.packagesProposals).toHaveLength(0);
      expect((await runs.get(run.id))!.packagesRequest!.note).toMatch(/svc\/go\.mod changes more/);
    });
  });

  it("GivenThePackagesCouldNotBeResolved_WhenTheBuildReports_ThenAndyIsAskedWithTheReason", async () => {
    const { ticket, run } = await started();
    const opened = await service.requestPackages(run.id, run.executor!, {
      error: "pnpm couldn't add zod: 404",
    });
    expect(opened).toBe(false);
    await report(run);
    expect(host.packagesProposals).toHaveLength(0);
    expect((await runs.get(run.id))!.error).toContain(
      "(zod). The platform couldn't add them: pnpm couldn't add zod: 404.",
    );
    expect((await now(ticket)).needsAttention).toBe(true);
  });

  it("GivenFilesThatChangeMoreThanPackages_WhenRequested_ThenNoPrOpensAndTheReasonIsKept", async () => {
    const { run } = await started();
    const content = JSON.stringify({ name: "web", bin: "x", dependencies: {} });
    await service.requestPackages(run.id, run.executor!, {
      ...request,
      files: [{ path: "package.json", content }, request.files[1]!],
    });
    expect(host.packagesProposals).toHaveLength(0);
    expect((await runs.get(run.id))!.packagesRequest!.note).toMatch(/changes more than/);
  });

  it("GivenACommitOffTheDefaultBranch_WhenRequested_ThenNoPrOpens", async () => {
    const { run } = await started();
    host.behindDefault.add("main");
    expect(await service.requestPackages(run.id, run.executor!, request)).toBe(false);
    expect((await runs.get(run.id))!.packagesRequest!.note).toMatch(/default branch/);
  });

  it("GivenARepeatedRequest_WhenReceived_ThenOnePrOpens", async () => {
    const { run } = await started();
    await service.requestPackages(run.id, run.executor!, request);
    expect(await service.requestPackages(run.id, run.executor!, request)).toBe(true);
    expect(host.packagesProposals).toHaveLength(1);
  });

  it("GivenThreeEarlierPackagesPrs_WhenRequestedAgain_ThenTheCapRefusesIt", async () => {
    const { ticket, run } = await started();
    const pullRequest = {
      number: 1,
      url: `${REPO.url}/pull/1`,
      ticket: "AI-9",
      packages: [],
      goModules: [],
    };
    vi.spyOn(runs, "listForTicket").mockResolvedValue(
      ["a", "b", "c"].map((id) => ({
        ...run,
        id,
        ticketId: ticket.id,
        packagesRequest: { at: NOW.toISOString(), pullRequest, note: null },
      })),
    );
    expect(await service.requestPackages(run.id, run.executor!, request)).toBe(false);
    expect((await runs.get(run.id))!.packagesRequest!.note).toMatch(/already had 3 pull requests/);
  });

  it("GivenAnotherCallerOrAFinishedBuild_WhenRequested_ThenItIsRefused", async () => {
    const { run } = await started();
    const other = { ...run.executor!, externalId: "someone-else" };
    await expect(service.requestPackages(run.id, other, request)).rejects.toMatchObject({
      code: "forbidden",
    });
    await report(run);
    await expect(service.requestPackages(run.id, run.executor!, request)).rejects.toMatchObject({
      code: "run_finished",
    });
    expect(host.packagesProposals).toHaveLength(0);
  });
});
