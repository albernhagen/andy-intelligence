import {
  InMemoryDeploymentStore,
  InMemoryWatchdogQueue,
  InMemoryWorkTracker,
  type CodeHostEvent,
  type NewTicket,
  type Project,
  type PullRequest,
  type Ticket,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DEPLOY_START_MS, DeployStartCheck } from "./deploy-started";
import { PullRequestTickets } from "./pull-requests";
import { TicketService } from "./tickets";
import { VERIFY_STARTED_PREFIX } from "./verify-history";
import { VERIFYING_NEEDS_YOU_MS, VerifyingChecks } from "./verifying";

const story: NewTicket = {
  type: "feature",
  title: "Board",
  body: "Andy can't see tickets.",
  acceptanceCriteria: ["WHEN Andy opens the board THE SYSTEM SHALL list tickets"],
  size: "S",
  sizeReason: "one screen",
};

const merged: Extract<CodeHostEvent, { kind: "pull_request" }> = {
  kind: "pull_request",
  deliveryId: "d-1",
  projectId: "ai",
  repo: "albernhagen/andy-intelligence",
  action: "closed",
  receivedAt: "2026-11-04T12:00:00.000Z",
  pullRequest: {
    number: 70,
    state: "merged",
    draft: false,
    title: "AI-1: something",
    bodyFirstLine: "",
    fromFork: false,
    intoDefaultBranch: true,
    headRef: "AI-1/something",
    headSha: "abc",
    baseRef: "main",
    url: "https://github.com/albernhagen/andy-intelligence/pull/70",
  } satisfies PullRequest,
};

/** Workflow texts here are JSON, which is YAML: the real parser is wired in by apps/api. */
const workflow = (on: unknown) => JSON.stringify({ on, jobs: {} });

describe("a merge that started no deploy (AI-1516)", () => {
  const FILE = "deploy-prod.yml";
  const sha = (c: string) => c.repeat(40);
  let tracker: InMemoryWorkTracker;
  let queue: InMemoryWatchdogQueue;
  let service: TicketService;
  let checks: VerifyingChecks;
  let prs: PullRequestTickets;
  let project: Project;
  let clock: number;
  /** What GitHub answers per merge commit; a commit not listed has no run. */
  let runs: Map<string, boolean | null | Error>;
  /** The named workflow's text as GitHub has it; null: no such file. */
  let file: string | null | Error;
  /** Which merge commits a deployed commit contains; null: GitHub can't say. */
  let contains: Map<string, string[] | null>;
  let deployments: InMemoryDeploymentStore;
  const hasWorkflowRun = vi.fn(async (_repo: string, _workflow: string, commit: string) => {
    const answer = runs.get(commit) ?? (runs.has(commit) ? null : false);
    if (answer instanceof Error) throw answer;
    return answer;
  });

  const readFile = vi.fn(async (_repo: string, _path: string, _ref: string) => {
    if (file instanceof Error) throw file;
    return file;
  });
  const host = {
    hasWorkflowRun,
    readFile,
    getRepo: async (fullName: string) => ({
      fullName,
      defaultBranch: "main",
      private: false,
      url: `https://github.com/${fullName}`,
    }),
    headContains: async (_repo: string, head: string, base: string) => {
      const held = contains.get(head);
      return held === null ? null : (held ?? []).includes(base);
    },
  };

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    hasWorkflowRun.mockClear();
    readFile.mockClear();
    runs = new Map();
    file = workflow({ push: { branches: ["main"], paths: ["src/**"] }, workflow_dispatch: null });
    contains = new Map();
    deployments = new InMemoryDeploymentStore();
    clock = Date.parse("2026-12-31T12:00:00.000Z");
    const now = () => new Date(clock);
    tracker = new InMemoryWorkTracker(now);
    queue = new InMemoryWatchdogQueue();
    checks = new VerifyingChecks(tracker, queue, now).checkDeployStartsWith(
      new DeployStartCheck(tracker, host, () => service, now, {
        deployments,
        parseYaml: JSON.parse,
      }),
    );
    service = new TicketService(tracker, null, null, now, null, undefined, (t) =>
      t.stage === "verifying" ? checks.entered(t) : Promise.resolve(),
    );
    prs = new PullRequestTickets(service, tracker);
    project = await tracker.createProject({ name: "MEDI", key: "AI", repos: [merged.repo] });
    await setKind("own-workflow");
  });

  async function setKind(deployKind: Project["deployKind"]) {
    project = await tracker.updateProject(project.id, { deployKind, deployWorkflow: FILE });
  }
  const merge = (mergeSha: string, number = 70) =>
    prs.apply({ ...merged, pullRequest: { ...merged.pullRequest, number, mergeSha } }, project);
  async function mergedTicket(): Promise<Ticket> {
    const t = await service.create(project.id, story, "andy");
    await service.move(project.id, t.id, "ready_for_review", "andy", { force: true });
    await merge(sha("1"));
    return t;
  }
  const reload = async (t: Ticket) => (await tracker.getTicket(project.id, t.id))!;
  /** Records a finished deploy of `gitSha`, started `ms` after the merge was linked. */
  async function deployed(gitSha: string, status: "succeeded" | "failed", ms: number) {
    const at = new Date(Date.parse("2026-12-31T12:00:00.000Z") + ms).toISOString();
    await deployments.recordRun({
      projectId: project.id,
      environment: "prod",
      imageDigest: null,
      gitSha,
      kind: "deploy",
      status,
      startedAt: at,
      finishedAt: at,
      actor: "system",
      previousDeploymentId: null,
      url: null,
      runUrl: `https://github.com/${merged.repo}/actions/runs/${gitSha.slice(0, 1)}`,
    });
  }
  /** Delivers every check due `ms` after the merge; their outcomes. */
  async function deliver(ms: number) {
    clock = Date.parse("2026-12-31T12:00:00.000Z") + ms;
    const outcomes = [];
    for (const c of queue.takeDue(new Date(clock))) {
      if (c.kind === "verifying") outcomes.push(await checks.check(c.projectId, c.ticketId));
    }
    return outcomes;
  }

  it("GivenNoRunForTheMerge_WhenChecked_ThenDoneUnflaggedWithACommentSayingSo", async () => {
    const t = await mergedTicket();
    expect(await deliver(DEPLOY_START_MS)).toEqual(["no_deploy"]);
    expect(hasWorkflowRun.mock.calls).toEqual([[merged.repo, FILE, sha("1")]]);
    expect(await reload(t)).toMatchObject({
      stage: "done",
      needsAttention: false,
      verification: null,
    });
    const comment = (await tracker.listEvents(project.id, t.id)).findLast(
      (e) => e.kind === "comment",
    );
    expect(comment?.body).toContain("This merge started no deploy");
    expect(comment?.body).toContain(FILE);
    expect(await deliver(VERIFYING_NEEDS_YOU_MS)).toEqual(["left"]);
  });

  it("GivenARunForTheMerge_WhenChecked_ThenItWaitsAndTheTwoHourCheckStillFlagsIt", async () => {
    const t = await mergedTicket();
    runs.set(sha("1"), true); // running, finished or cancelled for a newer one: a run is a run
    expect(await deliver(DEPLOY_START_MS)).toEqual(["deploying"]);
    expect(await reload(t)).toMatchObject({ stage: "verifying", needsAttention: false });
    expect(await deliver(VERIFYING_NEEDS_YOU_MS)).toEqual(["flagged"]);
    expect(hasWorkflowRun).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["fails", new Error("API rate limit")],
    ["doesn't know the workflow", null],
  ])("GivenGitHub %s, WhenChecked, ThenItStaysAndTheTwoHourCheckDecides", async (_w, answer) => {
    const t = await mergedTicket();
    runs.set(sha("1"), answer);
    expect(await deliver(DEPLOY_START_MS)).toEqual(["deploy_unknown"]);
    expect(await reload(t)).toMatchObject({ stage: "verifying", needsAttention: false });
    expect(await deliver(VERIFYING_NEEDS_YOU_MS)).toEqual(["flagged"]);
  });

  it("GivenASecondMergeOfTheTicketThatDeploys_WhenChecked_ThenItWaitsForThatDeploy", async () => {
    const t = await mergedTicket();
    clock += 60_000;
    await merge(sha("2"), 71);
    runs.set(sha("2"), true);
    expect(await deliver(DEPLOY_START_MS)).toEqual(["deploying"]);
    expect((await reload(t)).stage).toBe("verifying");
  });

  it("GivenAPostDeployCheckHasTheTicket_WhenChecked_ThenItIsLeftToTheVerdict", async () => {
    const t = await mergedTicket();
    await tracker.addComment(
      project.id,
      t.id,
      `${VERIFY_STARTED_PREFIX} on prod (abc1234), agent task r1.`,
      "system",
    );
    expect(await deliver(DEPLOY_START_MS)).toEqual(["deploying"]);
    expect(hasWorkflowRun).not.toHaveBeenCalled();
  });

  it("GivenAMoveByHand_WhenChecked_ThenGitHubIsNotAskedAndItStays", async () => {
    const t = await service.create(project.id, story, "andy");
    await service.move(project.id, t.id, "ready_for_review", "andy", { force: true });
    await service.move(project.id, t.id, "verifying", "andy");
    expect(await deliver(DEPLOY_START_MS)).toEqual(["superseded"]);
    expect((await reload(t)).stage).toBe("verifying");
    expect(hasWorkflowRun).not.toHaveBeenCalled();
  });

  it.each([
    ["is started by hand only", workflow({ workflow_dispatch: null })],
    ["starts after another one", workflow({ workflow_run: { workflows: ["CI"] } })],
    ["runs on pushes to another branch", workflow({ push: { branches: ["release"] } })],
    ["runs on tag pushes only", workflow({ push: { tags: ["v*"] } })],
    ["has no such file", null],
    ["isn't YAML", "on: ["],
    ["can't be read", new Error("API rate limit")],
  ])("GivenTheWorkflow %s, WhenNoRun, ThenTheTwoHourCheckDecides", async (_w, text) => {
    const t = await mergedTicket();
    file = text;
    expect(await deliver(DEPLOY_START_MS)).toEqual(["deploy_unknown"]);
    expect(await reload(t)).toMatchObject({ stage: "verifying", needsAttention: false });
    expect(await deliver(VERIFYING_NEEDS_YOU_MS)).toEqual(["flagged"]);
  });

  it("GivenNoRun_WhenChecked_ThenTheNamedWorkflowIsReadAtTheMergeCommit", async () => {
    await mergedTicket();
    await deliver(DEPLOY_START_MS);
    expect(readFile.mock.calls).toEqual([[merged.repo, `.github/workflows/${FILE}`, sha("1")]]);
  });

  it.each(["succeeded", "failed"] as const)(
    "GivenARecordedDeployThat %s AndContainsTheCommit, WhenChecked, ThenItStays",
    async (status) => {
      const t = await mergedTicket();
      await deployed(sha("9"), status, 60_000);
      contains.set(sha("9"), [sha("1")]);
      expect(await deliver(DEPLOY_START_MS)).toEqual(["deploying"]);
      expect(await reload(t)).toMatchObject({ stage: "verifying", needsAttention: false });
    },
  );

  it("GivenTheMergeWasLinkedHoursLate_WhenADeployBeforeThatContainsIt_ThenItStays", async () => {
    const t = await mergedTicket();
    await deployed(sha("9"), "succeeded", -2 * 60 * 60 * 1000);
    contains.set(sha("9"), [sha("1")]);
    expect(await deliver(DEPLOY_START_MS)).toEqual(["deploying"]);
    expect((await reload(t)).stage).toBe("verifying");
  });

  it("GivenARecordedDeployWithoutTheCommit_WhenChecked_ThenDone", async () => {
    const t = await mergedTicket();
    await deployed(sha("8"), "succeeded", 60_000);
    expect(await deliver(DEPLOY_START_MS)).toEqual(["no_deploy"]);
    expect((await reload(t)).stage).toBe("done");
  });

  it("GivenGitHubCantSayWhetherADeployContainsTheCommit_WhenChecked_ThenItStays", async () => {
    const t = await mergedTicket();
    await deployed(sha("9"), "failed", 60_000);
    contains.set(sha("9"), null);
    expect(await deliver(DEPLOY_START_MS)).toEqual(["deploy_unknown"]);
    expect((await reload(t)).stage).toBe("verifying");
  });

  it("GivenACloudRunProject_WhenItsPullRequestMerges_ThenOnlyTheTwoHourCheckIsQueued", async () => {
    await setKind("cloud-run");
    const t = await mergedTicket();
    expect(queue.queued.size).toBe(1);
    expect(await deliver(DEPLOY_START_MS)).toEqual([]);
    expect(await checks.check(project.id, t.id)).toBe("superseded");
    expect(hasWorkflowRun).not.toHaveBeenCalled();
  });
});
