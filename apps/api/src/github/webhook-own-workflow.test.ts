import {
  InMemoryCodeHost,
  InMemoryDeploymentStore,
  InMemoryOAuthGrantStore,
  InMemoryReleaseNoteStore,
  type DeployKind,
  type ReleaseListing,
} from "@andy/contracts";
import { sign } from "@octokit/webhooks-methods";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ClientMetadataResolver } from "../mcp/client-metadata";
import { mcpCaller } from "../mcp/test-client";
import { REPO, createdApp, githubApp } from "./test-app";
import { WEBHOOK_PATH } from "./webhooks";

/** AI-1515 (ADR-0763): signed `workflow_run` deliveries of a project that deploys its own way. */

const MCP_URL = "https://cp.example/mcp";
const sha = (c: string) => c.repeat(40);
/** Close to now, so Insights' 30-day window holds them. */
const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000).toISOString();

const deployRun = (over: Record<string, unknown> = {}) => ({
  id: 501,
  name: "Deploy prod",
  event: "push",
  status: "completed",
  conclusion: "success",
  head_branch: "main",
  head_sha: sha("a"),
  html_url: `https://github.com/${REPO}/actions/runs/501`,
  path: ".github/workflows/deploy-prod.yml",
  head_repository: { full_name: REPO },
  run_started_at: at(60),
  updated_at: at(55),
  ...over,
});

describe("Own-workflow deploys (AI-1515)", () => {
  let t: ReturnType<typeof githubApp>;
  let deployments: InMemoryDeploymentStore;
  let grants: InMemoryOAuthGrantStore;
  let deliveries: number;

  const setup = async (deployKind: DeployKind = "own-workflow", withStore = true) => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    deliveries = 0;
    deployments = new InMemoryDeploymentStore();
    grants = new InMemoryOAuthGrantStore();
    t = githubApp(
      {},
      {
        ...(withStore ? { deployments } : {}),
        releaseNotes: new InMemoryReleaseNoteStore(),
        mcp: { publicUrl: "https://cp.example", grants, clients: new ClientMetadataResolver() },
      },
    );
    // `main` holds commits a and b. The fake's own answer looks at one side only.
    vi.spyOn(t.host, "headContains").mockImplementation(
      (async (_repo: string, head: string, base: string) =>
        head === InMemoryCodeHost.DEFAULT_TIP &&
        [sha("a"), sha("b")].includes(base)) as InMemoryCodeHost["headContains"],
    );
    await t.connections.save({ ...createdApp, connectedAt: "2026-11-03T00:00:00.000Z" });
    await t.tracker.createProject({ name: "AI", key: "AI", repos: [REPO] });
    await t.tracker.updateProject("ai", {
      deployKind,
      deployWorkflow: "deploy-prod.yml",
      deployUrl: "https://medi.example.com",
    });
  };
  beforeEach(() => setup());

  const deliver = async (run: object, id = `d-${++deliveries}`) => {
    const body = JSON.stringify({
      action: "completed",
      repository: { full_name: REPO, default_branch: "main" },
      workflow_run: run,
    });
    const res = await t.app.request(WEBHOOK_PATH, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": "workflow_run",
        "x-github-delivery": id,
        "x-hub-signature-256": await sign(createdApp.webhookSecret, body),
      },
      body,
    });
    expect(res.status).toBe(200);
    return ((await res.json()) as { result: string }).result;
  };
  const recorded = () => deployments.list("ai", "prod");

  it("GivenTheDeployWorkflowEndsOnMain_WhenDelivered_ThenOneProdDeploymentIsRecorded", async () => {
    const run = deployRun();
    await deliver(run);
    expect(await recorded()).toEqual([
      expect.objectContaining({
        status: "succeeded",
        kind: "deploy",
        gitSha: sha("a"),
        runUrl: `https://github.com/${REPO}/actions/runs/501`,
        startedAt: run.run_started_at,
        finishedAt: run.updated_at,
        imageDigest: null,
        url: "https://medi.example.com",
      }),
    ]);
  });

  it("GivenATagNamedMainOnAnUnmergedCommit_WhenItsRunIsDelivered_ThenNoDeployIsRecorded", async () => {
    // GitHub reports a tag's name in `head_branch`.
    await deliver(deployRun({ event: "workflow_dispatch", head_sha: sha("c") }));
    expect(await recorded()).toEqual([]);
  });

  it("GivenGitHubCannotSayIfTheCommitIsOnMain_WhenRedeliveredLater_ThenItIsRecorded", async () => {
    vi.mocked(t.host.headContains).mockResolvedValueOnce(null);
    await deliver(deployRun(), "d-same");
    expect(await recorded()).toEqual([]);
    await deliver(deployRun(), "d-same");
    expect(await recorded()).toHaveLength(1);
  });

  it("GivenADeliveredRun_WhenDeliveredAgain_ThenOneDeploymentIsKept", async () => {
    const run = deployRun();
    expect(await deliver(run, "d-same")).toBe("recorded");
    expect(await deliver(run, "d-same")).toBe("duplicate");
    await deliver(run, "d-other-id");
    expect(await recorded()).toHaveLength(1);
  });

  it("GivenTheRecordFailed_WhenTheEventIsRedelivered_ThenItIsRecorded", async () => {
    vi.spyOn(deployments, "recordRun").mockRejectedValueOnce(new Error("store down"));
    await deliver(deployRun(), "d-same");
    expect(await recorded()).toEqual([]);
    await deliver(deployRun(), "d-same");
    expect(await recorded()).toHaveLength(1);
  });

  it("GivenAnyOtherRun_WhenDelivered_ThenNothingIsRecorded", async () => {
    for (const other of [
      { conclusion: "cancelled" },
      { conclusion: "skipped" },
      { path: ".github/workflows/ci.yml" },
      { head_branch: "feature" },
      { event: "pull_request" },
      { event: "pull_request", head_repository: { full_name: "stranger/fork" } },
      { head_repository: { full_name: "stranger/fork" } },
    ]) {
      await deliver(deployRun(other));
    }
    expect(await recorded()).toEqual([]);
  });

  it("GivenRecordedRuns_WhenReleasesAndInsightsAreRead_ThenTheyComeFromThem", async () => {
    await deliver(deployRun());
    await deliver(
      deployRun({ id: 502, head_sha: sha("b"), run_started_at: at(30), updated_at: at(25) }),
    );
    t.host.commitRanges.set(`${sha("a")}...${sha("b")}`, {
      status: "ahead",
      commits: { items: [{ sha: sha("b"), title: "Add doses (#7)" }], complete: true },
    });

    const listing = (await (await t.call("/api/projects/ai/releases")).json()) as ReleaseListing;
    expect(listing.items.map((i) => i.deployment.gitSha)).toEqual([sha("b"), sha("a")]);
    expect(listing.items[0]!.release).toMatchObject({
      status: "listed",
      entries: [{ prNumber: 7 }],
    });

    const mcp = await mcpCaller(t.app, grants, MCP_URL);
    const result = await mcp("list_releases", { project: "AI" });
    expect(result.isError).toBe(false);
    expect(result.text).toContain("AI prod releases: 2 deployments, newest first.");

    const dora = (await (await t.call("/api/projects/ai/dora")).json()) as {
      windows: { metrics: { deployments: number } }[];
      latestGood: { gitSha: string };
    };
    expect(dora.windows[0]!.metrics.deployments).toBe(2);
    expect(dora.latestGood.gitSha).toBe(sha("b"));
  });

  it("GivenAnOlderDeploy_WhenReRunAndItSucceeds_ThenReleasesAndListReleasesShowItsCommitLive", async () => {
    await deliver(deployRun());
    await deliver(
      deployRun({ id: 502, head_sha: sha("b"), run_started_at: at(30), updated_at: at(25) }),
    );
    const again = deployRun({ run_started_at: at(10), updated_at: at(5) });
    await deliver(again);
    await deliver(again);

    const listing = (await (await t.call("/api/projects/ai/releases")).json()) as ReleaseListing;
    expect(listing.items.map((i) => i.deployment.gitSha)).toEqual([sha("a"), sha("b"), sha("a")]);
    const mcp = await mcpCaller(t.app, grants, MCP_URL);
    const { text } = await mcp("list_releases", { project: "AI" });
    expect(text).toContain("AI prod releases: 3 deployments, newest first.");
    expect(text.indexOf("aaaaaaa")).toBeLessThan(text.indexOf("bbbbbbb"));
    const dora = (await (await t.call("/api/projects/ai/dora")).json()) as {
      latestGood: { gitSha: string };
    };
    expect(dora.latestGood.gitSha).toBe(sha("a"));
  });

  it.each(["none", "cloud-run"] as const)(
    "GivenA%sProject_WhenARunIsDelivered_ThenNothingIsRecordedAndNoGitHubCallIsAdded",
    async (kind) => {
      const callsMade = async (withStore: boolean) => {
        await setup(kind, withStore);
        const calls: string[] = [];
        const proto = Object.getPrototypeOf(t.host) as object;
        for (const name of Object.getOwnPropertyNames(proto)) {
          const method = (t.host as unknown as Record<string, unknown>)[name];
          if (name === "constructor" || typeof method !== "function") continue;
          (t.host as unknown as Record<string, unknown>)[name] = (...args: unknown[]) => {
            calls.push(name);
            return (method as (...a: unknown[]) => unknown).apply(t.host, args);
          };
        }
        await deliver(deployRun());
        await deliver(deployRun({ path: ".github/workflows/deploy.yml" }));
        return calls;
      };
      const before = await callsMade(false);
      expect(await callsMade(true)).toEqual(before);
      expect(await recorded()).toEqual([]);
    },
  );
});
