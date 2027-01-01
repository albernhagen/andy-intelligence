import {
  FakeHealthProbe,
  InMemoryDeploymentStore,
  InMemoryWorkTracker,
  type Project,
  type Run,
  type Ticket,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { TicketService } from "./tickets";
import { VerificationService, type VerifyStarter } from "./verify-dispatch";
import { NOT_VERIFIED_WORDS } from "./verify-skip";

/** AI-1516: a recorded deploy of an `own-workflow` project goes through the same verification. */

const REPO = "albernhagen/medi";
const LIVE = "https://medi.example.com";
const NOW = new Date("2026-12-31T12:00:00.000Z");
const sha = (c: string) => c.repeat(40);

describe("verification of an own-workflow project (AI-1516)", () => {
  let tracker: InMemoryWorkTracker;
  let deployments: InMemoryDeploymentStore;
  let health: FakeHealthProbe;
  let verification: VerificationService;
  let project: Project;
  const requestVerify = vi.fn<VerifyStarter["requestVerify"]>();

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    requestVerify.mockReset().mockResolvedValue({ id: "run-1" } as Run);
    tracker = new InMemoryWorkTracker(() => NOW);
    deployments = new InMemoryDeploymentStore();
    health = new FakeHealthProbe();
    project = await tracker.createProject({ name: "MEDI", key: "MEDI", repos: [REPO] });
    project = await tracker.updateProject(project.id, {
      deployKind: "own-workflow",
      deployWorkflow: "deploy-prod.yml",
      deployUrl: LIVE,
      // Read for cloud-run only: this kind's deploys are prod ones.
      environments: "dev-and-prod",
    });
    verification = new VerificationService({
      tracker,
      deployments,
      codeHost: { headContains: async (_repo, _head, base) => base !== sha("9") },
      starter: { requestVerify },
      tickets: new TicketService(tracker, null, null, () => NOW),
      quotaLevels: async () => ({}),
      health,
      openDeployFix: async () => null,
      now: () => NOW,
    });
  });

  async function merged(mergeSha: string, marked: boolean): Promise<Ticket> {
    const criterion = "WHEN Andy opens the app THE SYSTEM SHALL list doses";
    const t = await tracker.createTicket(
      project.id,
      { type: "feature", title: "Doses", body: "b", acceptanceCriteria: [criterion] },
      "andy",
    );
    const link = { number: 1, url: `https://github.com/${REPO}/pull/1`, mergeSha };
    await tracker.linkPullRequest(project.id, t.id, { ...link, state: "merged" }, "system");
    return tracker.updateTicket(
      project.id,
      t.id,
      {
        fields: { postDeployCriteria: marked ? [criterion] : [] },
        stage: { to: "verifying", forced: true, reason: null },
      },
      "system",
    );
  }
  /** A finished run of the project's workflow, as `recordOwnWorkflowDeploy` stores it. */
  const deployed = async (status: "succeeded" | "failed", url: string | null = LIVE) =>
    (await deployments.recordRun({
      projectId: project.id,
      environment: "prod",
      imageDigest: null,
      gitSha: sha("d"),
      kind: "deploy",
      status,
      startedAt: NOW.toISOString(),
      finishedAt: NOW.toISOString(),
      actor: "system",
      url,
      runUrl: `https://github.com/${REPO}/actions/runs/1`,
    }))!;
  const reload = async (t: Ticket) => (await tracker.getTicket(project.id, t.id))!;
  const comments = async (t: Ticket) =>
    (await tracker.listEvents(project.id, t.id))
      .flatMap((e) => (e.kind === "comment" ? [e.body] : []))
      .join("\n");

  it("GivenAGoodDeploy_WhenRecorded_ThenItsLiveUrlIsHealthCheckedAndTheMarkedTicketChecked", async () => {
    const marked = await merged(sha("1"), true);
    const unmarked = await merged(sha("2"), false);
    const later = await merged(sha("9"), true); // not in the deployed commit

    expect(await verification.deploymentFinished(await deployed("succeeded"), project)).toBe(
      "started",
    );

    expect(health.asked).toEqual([`${LIVE}/health`]);
    expect(requestVerify).toHaveBeenCalledTimes(1);
    const [, input] = requestVerify.mock.calls[0]!;
    expect(input.ticketIds).toEqual([marked.id]);
    expect(input.prompt).toContain(LIVE);
    expect(await reload(unmarked)).toMatchObject({ stage: "done", verification: "not_verified" });
    expect((await reload(later)).stage).toBe("verifying");
  });

  it("GivenAFailedHealthCheck_WhenADeploySucceeds_ThenItsTicketsAreSentBackFlagged", async () => {
    const t = await merged(sha("1"), true);
    health.result = { ok: false, detail: "GET /health answered 500" };
    expect(await verification.deploymentFinished(await deployed("succeeded"), project)).toBe(
      "sent_back",
    );
    expect(await reload(t)).toMatchObject({ stage: "in_progress", needsAttention: true });
  });

  it("GivenNoLiveUrl_WhenADeploySucceeds_ThenItsTicketsAreDoneNotVerifiedSayingWhy", async () => {
    const t = await merged(sha("1"), true);
    const d = await deployed("succeeded", null);

    expect(await verification.deploymentFinished(d, project)).toBe("skipped");

    expect(await reload(t)).toMatchObject({
      stage: "done",
      verification: "not_verified",
      needsAttention: false,
    });
    expect(await comments(t)).toContain("the project has no live URL set");
    expect(await comments(t)).toContain(NOT_VERIFIED_WORDS);
    expect((await deployments.get(d.id))?.verification?.status).toBe("skipped");
    expect(health.asked).toEqual([]);
    expect(requestVerify).not.toHaveBeenCalled();
  });

  it("GivenAFailedDeploy_WhenRecorded_ThenItsTicketsStayForTheFixDeployTicket", async () => {
    const t = await merged(sha("1"), true);
    expect(await verification.deploymentFinished(await deployed("failed"), project)).toBe(
      "left_to_deploy_fix",
    );
    expect(await reload(t)).toMatchObject({ stage: "verifying", needsAttention: false });
  });
});
