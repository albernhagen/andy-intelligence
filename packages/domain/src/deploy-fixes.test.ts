import {
  InMemoryCodeHost,
  InMemoryMergeQueueStore,
  InMemoryWorkTracker,
  type HeadCheck,
  type Project,
  type WorkflowRun,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEPLOY_FIX_CLAIM_MS,
  DEPLOY_FIX_FILING,
  DEPLOY_WORKFLOW_PATH,
  DeployFixes,
  deployFixTicket,
  deployFixTitle,
  deployOutcome,
} from "./deploy-fixes";
import { failedDeployRun } from "./deploy-failure-context";
import { MAIN_FIX_DAILY_CAP, isDeployFixTicketFor, mainFixTicket } from "./main-fixes";
import { DomainError, TicketService } from "./tickets";

const REPO = "albernhagen/andy-intelligence";
const TIP = "d".repeat(40);
const NEXT = "e".repeat(40);
const NOW = new Date("2026-12-09T19:30:00.000Z");
const RUN_ID = "4242";
/** A later failed deploy run asking whether a fix was already open (AI-659). */
const LATER_RUN = "4299";
const jobUrl = (runId: string, job: number) =>
  `https://github.com/${REPO}/actions/runs/${runId}/job/${job}`;
const job = (name: string, conclusion: HeadCheck["conclusion"], url: string): HeadCheck => ({
  name,
  status: "completed",
  conclusion,
  sourceId: null,
  id: 1,
  url,
});
const deployRun = (over: Partial<WorkflowRun> = {}): WorkflowRun => ({
  id: RUN_ID,
  name: "Deploy control plane",
  trigger: "push",
  status: "completed",
  conclusion: "failure",
  headBranch: "main",
  headSha: TIP,
  url: `https://github.com/${REPO}/actions/runs/${RUN_ID}`,
  path: DEPLOY_WORKFLOW_PATH,
  onDefaultBranch: true,
  ...over,
});
type DeployProject = Parameters<typeof deployOutcome>[1];
const CLOUD_RUN: DeployProject = { deployKind: "cloud-run", deployWorkflow: null, repos: [REPO] };
/** AI-1516: a project that deploys with a workflow of its own. */
const OWN_FILE = "deploy-prod.yml";
const OWN: DeployProject = {
  deployKind: "own-workflow",
  deployWorkflow: OWN_FILE,
  repos: [REPO, "albernhagen/docs"],
};
const ownRun = (over: Partial<WorkflowRun> = {}): WorkflowRun =>
  deployRun({ path: `.github/workflows/${OWN_FILE}`, headRepo: REPO, ...over });

describe("deployOutcome", () => {
  it("GivenADeployRunOnMain_WhenItEnds_ThenFailureAndTimeoutFailAndSuccessSucceeds", () => {
    expect(deployOutcome(REPO, CLOUD_RUN, deployRun())).toBe("failed");
    expect(deployOutcome(REPO, CLOUD_RUN, deployRun({ conclusion: "timed_out" }))).toBe("failed");
    expect(deployOutcome(REPO, CLOUD_RUN, deployRun({ conclusion: "success" }))).toBe("succeeded");
    expect(deployOutcome(REPO, CLOUD_RUN, deployRun({ trigger: "workflow_dispatch" }))).toBe(
      "failed",
    );
  });

  it("GivenAnythingElse_WhenItEnds_ThenItIsNotADeployOutcome", () => {
    const none = (p: DeployProject, r: WorkflowRun) => deployOutcome(REPO, p, r);
    expect(none({ ...CLOUD_RUN, deployKind: "none" }, deployRun())).toBeNull();
    // AI-1516: a named file counts for its own kind only.
    expect(none({ ...OWN, deployKind: "none" }, ownRun())).toBeNull();
    expect(none({ ...OWN, deployKind: "cloud-run" }, ownRun())).toBeNull();
    expect(none(CLOUD_RUN, deployRun({ conclusion: "cancelled" }))).toBeNull();
    expect(none(CLOUD_RUN, deployRun({ path: ".github/workflows/ci.yml" }))).toBeNull();
    expect(none(CLOUD_RUN, deployRun({ path: undefined }))).toBeNull();
    expect(none(CLOUD_RUN, deployRun({ onDefaultBranch: false }))).toBeNull();
    expect(none(CLOUD_RUN, deployRun({ onDefaultBranch: undefined }))).toBeNull();
    // A fork's PR can't start a push or dispatch run; a PR-triggered run never counts.
    expect(none(CLOUD_RUN, deployRun({ trigger: "pull_request" }))).toBeNull();
    expect(none(CLOUD_RUN, deployRun({ status: "in_progress", conclusion: null }))).toBeNull();
    expect(none(CLOUD_RUN, deployRun({ id: "../1" }))).toBeNull();
    expect(none(CLOUD_RUN, deployRun({ headSha: "zz" }))).toBeNull();
    expect(deployOutcome("not a repo", CLOUD_RUN, deployRun())).toBeNull();
  });

  it("GivenAnOwnWorkflowProject_WhenARunEnds_ThenOnlyItsNamedFileInItsFirstRepoCounts", () => {
    expect(deployOutcome(REPO, OWN, ownRun())).toBe("failed");
    expect(deployOutcome(REPO, OWN, ownRun({ conclusion: "success" }))).toBe("succeeded");
    expect(deployOutcome(REPO, OWN, ownRun({ conclusion: "cancelled" }))).toBeNull();
    expect(deployOutcome(REPO, OWN, ownRun({ path: DEPLOY_WORKFLOW_PATH }))).toBeNull();
    expect(deployOutcome(REPO, OWN, ownRun({ onDefaultBranch: false }))).toBeNull();
    expect(deployOutcome(REPO, OWN, ownRun({ headRepo: "stranger/fork" }))).toBeNull();
    expect(deployOutcome(REPO, { ...OWN, deployWorkflow: null }, ownRun())).toBeNull();
    const second = "albernhagen/docs";
    expect(deployOutcome(second, OWN, ownRun({ headRepo: second }))).toBeNull();
  });
});

describe("deployFixTicket", () => {
  it("GivenFailedJobs_WhenBuilt_ThenABuildableBugWithTheRunAndJobLinksAndTheRepoLine", () => {
    const t = deployFixTicket(REPO, TIP, RUN_ID, [{ name: "image-scan", url: jobUrl(RUN_ID, 7) }]);
    expect(t).toMatchObject({
      type: "bug",
      title: "Fix deploy: image-scan failed",
      size: "S",
      overrides: { assignee: "agent" },
    });
    expect(t.body).toContain(`Repo: ${REPO}`);
    expect(t.body).toContain(`Failed run: https://github.com/${REPO}/actions/runs/${RUN_ID}`);
    expect(t.body).toContain(`- \`image-scan\`: ${jobUrl(RUN_ID, 7)}`);
    expect(t.body).toContain("don't use the deploy's break-glass input");
    expect(t.acceptanceCriteria![0]).toMatch(/deploy workflow shall succeed/);
    expect(isDeployFixTicketFor({ title: t.title, body: t.body! }, REPO)).toBe(true);
    expect(isDeployFixTicketFor({ title: t.title, body: t.body! }, "someone/else")).toBe(false);
  });

  it("GivenAnOwnWorkflow_WhenBuilt_ThenItNamesTheFileAndNoStepTheWorkflowMayLack", () => {
    const file = `.github/workflows/${OWN_FILE}`;
    const t = deployFixTicket(REPO, TIP, RUN_ID, [], file);
    const text = [t.title, t.body, ...t.acceptanceCriteria!].join("\n");
    expect(text).toContain(file);
    expect(text).toContain("Don't skip or weaken any step of the workflow");
    expect(text).not.toMatch(/scan|break-glass|image|vulnerability/i);
    expect(isDeployFixTicketFor({ title: t.title, body: t.body! }, REPO)).toBe(true);
  });

  it("GivenNoSafeJobName_WhenTitled_ThenItNamesTheWorkflow", () => {
    expect(deployFixTitle([])).toBe("Fix deploy: the deploy workflow failed");
    expect(deployFixTitle(["[x](https://evil.example)"])).toBe(
      "Fix deploy: the deploy workflow failed",
    );
    const t = deployFixTicket(REPO, TIP, RUN_ID, []);
    expect(t.body).toContain(`- https://github.com/${REPO}/actions/runs/${RUN_ID}`);
  });
});

describe("DeployFixes", () => {
  let host: InMemoryCodeHost;
  let tracker: InMemoryWorkTracker;
  let store: InMemoryMergeQueueStore;
  let project: Project;
  let start: ReturnType<typeof vi.fn>;
  let active: { id: string }[];
  let clock: Date;
  let fixes: DeployFixes;
  let service: TicketService;

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    clock = NOW;
    host = new InMemoryCodeHost([
      { fullName: REPO, defaultBranch: "main", private: false, url: `https://github.com/${REPO}` },
    ]);
    host.commitChecks.set(TIP, {
      items: [
        job("image-scan", "failure", jobUrl(RUN_ID, 7)),
        job("deploy", "skipped", jobUrl(RUN_ID, 8)),
        // Another workflow's failed check on the same commit is not the deploy's.
        job("ci", "failure", jobUrl("999", 1)),
      ],
      complete: true,
    });
    tracker = new InMemoryWorkTracker(() => clock);
    project = await tracker.createProject({ name: "AI", key: "AI", repos: [REPO] });
    project = await tracker.updateProject(project.id, {
      buildEnabled: true,
      deployKind: "cloud-run",
    });
    store = new InMemoryMergeQueueStore();
    start = vi.fn(async () => ({}));
    active = [];
    service = new TicketService(
      tracker,
      null,
      async () => {},
      () => clock,
    );
    fixes = new DeployFixes(
      host,
      tracker,
      () => service,
      { start, activeForTicket: async () => active } as never,
      store,
      () => clock,
    );
  });

  const fixTickets = async () =>
    (await tracker.listTickets(project.id)).filter((t) => isDeployFixTicketFor(t, REPO));
  const comments = async (ticketId: string) =>
    JSON.stringify(await tracker.listEvents(project.id, ticketId));

  it("GivenAFailedDeployOnMain_WhenItEnds_ThenOneReadyFixTicketNamesTheJobAndItsBuildStarts", async () => {
    await fixes.workflowRunCompleted(project, REPO, deployRun());
    const [ticket, ...more] = await fixTickets();
    expect(more).toEqual([]);
    expect(ticket).toMatchObject({ title: "Fix deploy: image-scan failed", stage: "ready" });
    expect(ticket!.body).toContain(jobUrl(RUN_ID, 7));
    expect(ticket!.body).not.toContain("`ci`");
    expect(start).toHaveBeenCalledWith(project.id, ticket!.id, "build");
    expect((await store.get(REPO)).deployFix).toMatchObject({
      ticketId: ticket!.id,
      key: ticket!.key,
      runId: RUN_ID,
      recovered: false,
    });
  });

  it("GivenAnOpenFix_WhenTheDeployFailsAgain_ThenItCommentsAndFilesNothingMore", async () => {
    await fixes.workflowRunCompleted(project, REPO, deployRun());
    start.mockClear();
    await fixes.workflowRunCompleted(project, REPO, deployRun({ id: "4243", headSha: NEXT }));
    const [ticket, ...more] = await fixTickets();
    expect(more).toEqual([]);
    expect(start).not.toHaveBeenCalled();
    expect(await comments(ticket!.id)).toContain("The deploy failed again at eeeeeeeeeeee");
  });

  describe("openFix (AI-659)", () => {
    it("GivenNoFailedDeploy_WhenAsked_ThenNone", async () => {
      expect(await fixes.openFix(REPO, LATER_RUN)).toBeNull();
    });

    it("GivenAnOpenFixTicket_WhenAsked_ThenItsKey", async () => {
      await fixes.workflowRunCompleted(project, REPO, deployRun());
      const [ticket] = await fixTickets();
      expect(await fixes.openFix(REPO, LATER_RUN)).toBe(ticket!.key);
      // The run that filed it is the failure itself, not an earlier one.
      expect(await fixes.openFix(REPO, RUN_ID)).toBeNull();
    });

    it("GivenAFixFiledAndAReportNamingNoRun_WhenAsked_ThenNoneAsItMayBeTheFilingRun", async () => {
      await fixes.workflowRunCompleted(project, REPO, deployRun());
      expect(await fixTickets()).toHaveLength(1);
      expect(await fixes.openFix(REPO, null)).toBeNull();
    });

    it("GivenAGoodDeploySinceTheFixWasFiled_WhenAsked_ThenNone", async () => {
      await fixes.workflowRunCompleted(project, REPO, deployRun());
      await fixes.workflowRunCompleted(
        project,
        REPO,
        deployRun({ id: "4243", headSha: NEXT, conclusion: "success" }),
      );
      expect(await fixes.openFix(REPO, LATER_RUN)).toBeNull();
    });

    it("GivenTheFixMerged_WhenAsked_ThenNone", async () => {
      await fixes.workflowRunCompleted(project, REPO, deployRun());
      const [ticket] = await fixTickets();
      for (const to of ["in_progress", "ready_for_review", "verifying"] as const) {
        await tracker.updateTicket(
          project.id,
          ticket!.id,
          { fields: {}, stage: { to, forced: true, reason: null } },
          "system",
        );
      }
      expect(await fixes.openFix(REPO, LATER_RUN)).toBeNull();
    });

    it("GivenAFilingUnderWay_WhenAskedWithinTheClaim_ThenFilingElseNone", async () => {
      const q = await store.get(REPO);
      await store.put(
        {
          ...q,
          deployFix: {
            projectId: project.id,
            ticketId: null,
            key: null,
            runId: RUN_ID,
            at: NOW.toISOString(),
            recovered: false,
          },
        },
        q.version,
      );
      expect(await fixes.openFix(REPO, LATER_RUN)).toBe(DEPLOY_FIX_FILING);
      clock = new Date(NOW.getTime() + DEPLOY_FIX_CLAIM_MS);
      expect(await fixes.openFix(REPO, LATER_RUN)).toBeNull();
    });
  });

  it("GivenTheFixIsDone_WhenTheDeployFailsAgain_ThenANewStreakFilesANewTicket", async () => {
    await fixes.workflowRunCompleted(project, REPO, deployRun());
    const [first] = await fixTickets();
    await tracker.updateTicket(
      project.id,
      first!.id,
      { fields: {}, stage: { to: "done", forced: true, reason: null } },
      "system",
    );
    await fixes.workflowRunCompleted(project, REPO, deployRun({ id: "4243", headSha: NEXT }));
    expect(await fixTickets()).toHaveLength(2);
  });

  it("GivenTheRecordWasLost_WhenTheDeployFails_ThenTheOpenFixIsReused", async () => {
    await fixes.workflowRunCompleted(project, REPO, deployRun());
    const q = await store.get(REPO);
    await store.put({ ...q, deployFix: null }, q.version);
    await fixes.workflowRunCompleted(project, REPO, deployRun({ id: "4243", headSha: NEXT }));
    const [ticket, ...more] = await fixTickets();
    expect(more).toEqual([]);
    expect(await comments(ticket!.id)).toContain("The deploy failed again");
    expect((await store.get(REPO)).deployFix?.ticketId).toBe(ticket!.id);
  });

  it("GivenAFreshClaimByAnotherFiling_WhenTheDeployFails_ThenNothingIsFiled", async () => {
    const q = await store.get(REPO);
    await store.put(
      {
        ...q,
        deployFix: {
          projectId: project.id,
          ticketId: null,
          key: null,
          runId: "1",
          at: new Date(NOW.getTime() - 1000).toISOString(),
          recovered: false,
        },
      },
      q.version,
    );
    await fixes.workflowRunCompleted(project, REPO, deployRun());
    expect(await fixTickets()).toEqual([]);
    // A stale claim (a crashed filing) is taken over.
    clock = new Date(NOW.getTime() + DEPLOY_FIX_CLAIM_MS);
    await fixes.workflowRunCompleted(project, REPO, deployRun({ id: "4243" }));
    expect(await fixTickets()).toHaveLength(1);
  });

  it("GivenTheSharedDailyCapIsReached_WhenTheDeployFails_ThenTheTicketIsFlaggedWithTheRunLink", async () => {
    // Main's own fixes count toward the same cap.
    for (let i = 0; i < MAIN_FIX_DAILY_CAP; i++) {
      const t = await tracker.createTicket(project.id, mainFixTicket(REPO, TIP, []), "system");
      await tracker.updateTicket(
        project.id,
        t.id,
        { fields: {}, stage: { to: "done", forced: true, reason: null } },
        "system",
      );
    }
    await fixes.workflowRunCompleted(project, REPO, deployRun());
    const [ticket] = await fixTickets();
    expect(ticket).toMatchObject({ stage: "backlog", needsAttention: true });
    expect(ticket!.needsYouReason).toMatchObject({ kind: "system", cause: "deploy_fix" });
    expect(JSON.stringify(ticket!.needsYouReason)).toContain(
      `https://github.com/${REPO}/actions/runs/${RUN_ID}`,
    );
    expect(start).not.toHaveBeenCalled();
  });

  it("GivenBuildsOff_WhenTheDeployFails_ThenTheTicketIsFlaggedWithTheRefusal", async () => {
    start.mockRejectedValueOnce(new DomainError("not_buildable", "builds are off for project AI"));
    await fixes.workflowRunCompleted(project, REPO, deployRun());
    const [ticket] = await fixTickets();
    expect(ticket!.needsYouReason).toMatchObject({ cause: "deploy_fix" });
    expect(JSON.stringify(ticket!.needsYouReason)).toContain("builds are off");
  });

  it("GivenAnUnreadableCheckListing_WhenTheDeployFails_ThenTheRunIsLinked", async () => {
    vi.spyOn(host, "listHeadChecks").mockRejectedValueOnce(new Error("quota"));
    await fixes.workflowRunCompleted(project, REPO, deployRun());
    const [ticket] = await fixTickets();
    expect(ticket!.title).toBe("Fix deploy: the deploy workflow failed");
  });

  describe("an own-workflow project (AI-1516)", () => {
    beforeEach(async () => {
      project = await tracker.updateProject(project.id, {
        deployKind: "own-workflow",
        deployWorkflow: OWN_FILE,
      });
    });

    it("GivenItsNamedWorkflow_WhenRunsFail_ThenOneFixTicketAndTheLaterFailureComments", async () => {
      await fixes.workflowRunCompleted(project, REPO, ownRun());
      await fixes.workflowRunCompleted(project, REPO, ownRun({ id: "4243", headSha: NEXT }));
      const [ticket, ...more] = await fixTickets();
      expect(more).toEqual([]);
      expect(ticket).toMatchObject({ stage: "ready" });
      expect(ticket!.body).toContain(`.github/workflows/${OWN_FILE}`);
      expect(ticket!.body).not.toContain("break-glass");
      expect(await comments(ticket!.id)).toContain("The deploy failed again at eeeeeeeeeeee");
      expect(start).toHaveBeenCalledTimes(1);
    });

    it.each([
      ["a tag named like main on an unmerged commit", () => Promise.resolve(false)],
      ["a commit GitHub can't place", () => Promise.resolve(null)],
      ["a compare that fails", () => Promise.reject(new Error("rate limit"))],
    ])("GivenARunOf%s_WhenItFails_ThenNothingIsFiled", async (_name, answer) => {
      vi.spyOn(host, "headContains").mockImplementation(answer);
      await fixes.workflowRunCompleted(project, REPO, ownRun());
      expect(await fixTickets()).toEqual([]);
      expect(start).not.toHaveBeenCalled();
    });

    it("GivenAnIdleFix_WhenARunOffTheBranchSucceeds_ThenTheFixStays", async () => {
      await fixes.workflowRunCompleted(project, REPO, ownRun());
      vi.spyOn(host, "headContains").mockResolvedValue(false);
      await fixes.workflowRunCompleted(
        project,
        REPO,
        ownRun({ id: "4243", headSha: NEXT, conclusion: "success" }),
      );
      expect((await fixTickets())[0]).toMatchObject({ stage: "ready" });
    });

    it("GivenTheDailyCapIsUsed_WhenItsWorkflowFails_ThenTheTicketIsFlaggedAndNoBuildStarts", async () => {
      for (let i = 0; i < MAIN_FIX_DAILY_CAP; i++) {
        const t = await tracker.createTicket(project.id, mainFixTicket(REPO, TIP, []), "system");
        await tracker.updateTicket(
          project.id,
          t.id,
          { fields: {}, stage: { to: "done", forced: true, reason: null } },
          "system",
        );
      }
      await fixes.workflowRunCompleted(project, REPO, ownRun());
      const [ticket] = await fixTickets();
      expect(ticket!.needsYouReason).toMatchObject({ cause: "deploy_fix" });
      expect(start).not.toHaveBeenCalled();
    });

    it("GivenAnIdleFix_WhenALaterRunSucceeds_ThenItIsCancelled", async () => {
      await fixes.workflowRunCompleted(project, REPO, ownRun());
      await fixes.workflowRunCompleted(
        project,
        REPO,
        ownRun({ id: "4243", headSha: NEXT, conclusion: "success" }),
      );
      expect((await fixTickets())[0]).toMatchObject({ stage: "cancelled", needsAttention: false });
    });

    it("GivenAnotherWorkflow_WhenItFails_ThenNothingIsFiled", async () => {
      await fixes.workflowRunCompleted(project, REPO, ownRun({ path: DEPLOY_WORKFLOW_PATH }));
      expect(await fixTickets()).toEqual([]);
    });
  });

  it("GivenAProjectThatDoesntDeploy_WhenARunFails_ThenNothingIsFiled", async () => {
    await fixes.workflowRunCompleted({ ...project, deployKind: "none" }, REPO, deployRun());
    expect(await fixTickets()).toEqual([]);
  });

  describe("a later good deploy", () => {
    it("GivenAnIdleFix_WhenADeploySucceeds_ThenItIsCancelledAndNoLongerFlagged", async () => {
      await fixes.workflowRunCompleted(project, REPO, deployRun());
      const [filed] = await fixTickets();
      await tracker.updateTicket(
        project.id,
        filed!.id,
        {
          fields: {
            needsAttention: true,
            needsYouReason: {
              kind: "system",
              cause: "deploy_fix",
              note: "Needs you: the fix task couldn't start.",
              at: clock.toISOString(),
            },
          },
        },
        "system",
      );
      const good = deployRun({ id: "4250", headSha: NEXT, conclusion: "success" });
      await fixes.workflowRunCompleted(project, REPO, good);
      const ticket = await tracker.getTicket(project.id, filed!.id);
      expect(ticket).toMatchObject({ stage: "cancelled", needsAttention: false });
      expect(await comments(filed!.id)).toContain("A later deploy succeeded at");
      expect(await fixes.openFix(REPO, "4299")).toBeNull();
    });

    it("GivenAGoodRunOlderThanTheFailure_WhenItEnds_ThenTheFixIsKeptAndNotRecovered", async () => {
      await fixes.workflowRunCompleted(project, REPO, deployRun());
      const [ticket] = await fixTickets();
      const older = deployRun({ id: "4100", headSha: NEXT, conclusion: "success" });
      await fixes.workflowRunCompleted(project, REPO, older);
      expect((await tracker.getTicket(project.id, ticket!.id))!.stage).toBe("ready");
      expect((await store.get(REPO)).deployFix?.recovered).toBe(false);
    });

    it("GivenInProgressUnflagged_WhenADeploySucceeds_ThenTheFixIsKept", async () => {
      await fixes.workflowRunCompleted(project, REPO, deployRun());
      const [ticket] = await fixTickets();
      await tracker.updateTicket(
        project.id,
        ticket!.id,
        { fields: {}, stage: { to: "in_progress", forced: true, reason: null } },
        "system",
      );
      await fixes.workflowRunCompleted(
        project,
        REPO,
        deployRun({ id: "4250", headSha: NEXT, conclusion: "success" }),
      );
      expect((await tracker.getTicket(project.id, ticket!.id))!.stage).toBe("in_progress");
      expect(await comments(ticket!.id)).toContain("before this fix merged");
    });

    it("GivenAnIdleFixCancelled_WhenTheDeployFailsAgain_ThenANewFixIsFiled", async () => {
      await fixes.workflowRunCompleted(project, REPO, deployRun());
      const good = deployRun({ id: "4250", headSha: NEXT, conclusion: "success" });
      await fixes.workflowRunCompleted(project, REPO, good);
      await fixes.workflowRunCompleted(project, REPO, deployRun({ id: "4252" }));
      const open = (await fixTickets()).filter((t) => t.stage !== "cancelled");
      expect(open).toHaveLength(1);
      expect(start).toHaveBeenCalledTimes(2);
    });

    it("GivenAFixTaskRunning_WhenADeploySucceeds_ThenTheTicketIsToldOnceAndKept", async () => {
      await fixes.workflowRunCompleted(project, REPO, deployRun());
      const [ticket] = await fixTickets();
      active = [{ id: "run-1" }];
      const good = deployRun({ id: "4250", headSha: NEXT, conclusion: "success" });
      await fixes.workflowRunCompleted(project, REPO, good);
      await fixes.workflowRunCompleted(project, REPO, { ...good, id: "4251" });
      const text = await comments(ticket!.id);
      expect(text.match(/The deploy succeeded at/g)).toHaveLength(1);
      expect(text).toContain("before this fix merged");
      expect((await tracker.getTicket(project.id, ticket!.id))!.stage).toBe("ready");
    });

    it("GivenAnOpenPr_WhenADeploySucceeds_ThenTheTicketIsKept", async () => {
      await fixes.workflowRunCompleted(project, REPO, deployRun());
      const [ticket] = await fixTickets();
      await tracker.updateTicket(
        project.id,
        ticket!.id,
        { fields: {}, stage: { to: "ready_for_review", forced: true, reason: null } },
        "system",
      );
      await fixes.workflowRunCompleted(
        project,
        REPO,
        deployRun({ id: "4250", headSha: NEXT, conclusion: "success" }),
      );
      expect((await tracker.getTicket(project.id, ticket!.id))!.stage).toBe("ready_for_review");
      expect(await comments(ticket!.id)).toContain("before this fix merged");
    });

    it("GivenRedAgainAfterGreen_WhenADeploySucceeds_ThenARunningFixIsToldAgain", async () => {
      await fixes.workflowRunCompleted(project, REPO, deployRun());
      const [ticket] = await fixTickets();
      active = [{ id: "run-1" }];
      const good = deployRun({ id: "4250", headSha: NEXT, conclusion: "success" });
      await fixes.workflowRunCompleted(project, REPO, good);
      await fixes.workflowRunCompleted(project, REPO, deployRun({ id: "4252" }));
      await fixes.workflowRunCompleted(project, REPO, { ...good, id: "4253" });
      expect((await comments(ticket!.id)).match(/The deploy succeeded at/g)).toHaveLength(2);
    });

    it("GivenTheFixIsDone_WhenADeploySucceeds_ThenItSaysMainDeploysAgain", async () => {
      await fixes.workflowRunCompleted(project, REPO, deployRun());
      const [ticket] = await fixTickets();
      await tracker.updateTicket(
        project.id,
        ticket!.id,
        { fields: {}, stage: { to: "done", forced: true, reason: null } },
        "system",
      );
      await fixes.workflowRunCompleted(
        project,
        REPO,
        deployRun({ id: "4250", headSha: NEXT, conclusion: "success" }),
      );
      expect(await comments(ticket!.id)).toContain("main deploys again");
    });

    it("GivenNoFix_WhenADeploySucceeds_ThenOneRecordReadAndNothingWritten", async () => {
      const put = vi.spyOn(store, "put");
      await fixes.workflowRunCompleted(project, REPO, deployRun({ conclusion: "success" }));
      expect(put).not.toHaveBeenCalled();
    });
  });

  describe("the failed run's mark (AI-1180)", () => {
    it("GivenAFailedDeploy_WhenFiled_ThenTheBuildPromptCanFindTheRun", async () => {
      await fixes.workflowRunCompleted(project, REPO, deployRun());
      const [ticket] = await fixTickets();
      expect(failedDeployRun(await tracker.listEvents(project.id, ticket!.id))).toEqual({
        repo: REPO,
        sha: TIP,
        runId: RUN_ID,
      });
    });

    it("GivenAnOpenFix_WhenTheDeployFailsAgain_ThenTheBuildReadsTheNewestRun", async () => {
      await fixes.workflowRunCompleted(project, REPO, deployRun());
      await fixes.workflowRunCompleted(project, REPO, deployRun({ id: LATER_RUN, headSha: NEXT }));
      const [ticket] = await fixTickets();
      expect(failedDeployRun(await tracker.listEvents(project.id, ticket!.id))).toEqual({
        repo: REPO,
        sha: NEXT,
        runId: LATER_RUN,
      });
    });
  });

  it("GivenTheStoreFails_WhenTheDeployFails_ThenItLogsAndNeverThrows", async () => {
    vi.spyOn(store, "get").mockRejectedValueOnce(new Error("firestore down"));
    await expect(fixes.workflowRunCompleted(project, REPO, deployRun())).resolves.toBeUndefined();
  });
});
