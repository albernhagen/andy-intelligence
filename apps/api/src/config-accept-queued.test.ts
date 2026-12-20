import {
  InMemoryConfigChangeStore,
  InMemoryOAuthGrantStore,
  InMemoryWatchdogQueue,
} from "@andy/contracts";
import { pendingConfigChange } from "@andy/contracts/testing";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { REPO, createdApp, githubApp } from "./github/test-app";
import { ClientMetadataResolver } from "./mcp/client-metadata";
import { mcpCaller } from "./mcp/test-client";

/**
 * AI-897 (ADR-0300): a config change accept whose PR opens in the background, over REST, MCP and
 * the queue's callback, in-process. GitHub is faked.
 */

const PUBLIC_URL = "http://localhost";

async function setup() {
  const grants = new InMemoryOAuthGrantStore();
  const changes = new InMemoryConfigChangeStore();
  const queue = new InMemoryWatchdogQueue();
  const t = githubApp(
    {},
    {
      mcp: { publicUrl: PUBLIC_URL, grants, clients: new ClientMetadataResolver() },
      configChanges: changes,
      watchdog: {
        queue,
        publicUrl: PUBLIC_URL,
        invokerEmail: "tasks-invoker@example.iam.gserviceaccount.com",
        verifyInvokerToken: async (jwt: string) => {
          if (jwt !== "invoker") throw new Error("bad token");
        },
      },
    },
  );
  await t.connections.save({ ...createdApp, connectedAt: "2026-11-03T00:00:00Z" });
  const project = await t.tracker.createProject({ name: "Trail log", key: "TRL", repos: [REPO] });
  await t.tracker.updateProject(project.id, { autopilot: false });
  await changes.createPending(
    pendingConfigChange({
      id: "cc-1",
      projectId: project.id,
      diff: {
        source: "review_findings",
        file: "AGENTS.md",
        kind: "missing-test",
        proposedText: "## Review lesson: missing-test",
        pulls: [{ repo: REPO, number: 1 }],
        examples: [],
      },
    }),
    10,
  );
  const mcp = await mcpCaller(t.app, grants, `${PUBLIC_URL}/mcp`);
  const rest = async (method: string, path: string, body?: unknown) => {
    const res = await t.call(
      path,
      body === undefined ? { method } : { method, body: JSON.stringify(body) },
    );
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- assertions read the JSON freely
    return { status: res.status, json: (await res.json()) as any };
  };
  const finish = (token: string | null) =>
    t.call(`/projects/${project.id}/config-changes/cc-1/accept-finish`, { method: "POST" }, token);
  return { t, mcp, rest, finish, queue, project };
}

describe("a queued config change accept (AI-897)", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  it("GivenAQueue_WhenAndyAcceptsOverRest_ThenItReturnsAtOnceAndTheCallbackOpensThePr", async () => {
    const { t, rest, finish, queue, project } = await setup();

    const accepted = await rest("POST", "/api/config-changes/decide", {
      ids: ["cc-1"],
      decision: "accept",
    });

    expect(accepted.status).toBe(200);
    expect(accepted.json).toMatchObject({ queued: true, pullRequest: null });
    expect(accepted.json.changes[0]).toMatchObject({
      status: "pending",
      prOpening: { ids: ["cc-1"], error: null },
    });
    expect(t.host.proposals).toEqual([]);
    const [check] = queue.takeDue(new Date(Date.now() + 60_000));
    expect(check).toMatchObject({ kind: "config_accept", projectId: project.id, changeId: "cc-1" });

    // Only the queue's invoker can finish it.
    expect((await finish(null)).status).toBe(401);
    expect((await finish("andy")).status).toBe(401);
    expect(t.host.proposals).toEqual([]);

    const first = await finish("invoker");
    expect(await first.json()).toEqual({ outcome: "accepted" });
    expect(await (await finish("invoker")).json()).toEqual({ outcome: "not_queued" });
    expect(t.host.proposals).toHaveLength(1);
    const read = await rest("GET", "/api/config-changes/cc-1");
    expect(read.json.status).toBe("accepted");
    expect(read.json.pullRequest.number).toBe(t.host.proposals[0]?.opened.number);
  });

  it("GivenTheHostRefuses_WhenTheCallbackRuns_ThenTheChangeShowsWhyAndAcceptingRetries", async () => {
    const { t, rest, finish } = await setup();
    await rest("POST", "/api/config-changes/decide", { ids: ["cc-1"], decision: "accept" });
    t.host.failPropose = new Error("Reference already exists");

    expect(await (await finish("invoker")).json()).toEqual({ outcome: "failed" });

    const read = await rest("GET", "/api/config-changes/cc-1");
    expect(read.json.status).toBe("pending");
    expect(read.json.prOpening.error).toContain("already exists");
    t.host.failPropose = null;
    const retried = await rest("POST", "/api/config-changes/decide", {
      ids: ["cc-1"],
      decision: "accept",
    });
    expect(retried.json.queued).toBe(true);
  });

  it("GivenAQueue_WhenAcceptedOverMcp_ThenItReturnsTheSamePendingState", async () => {
    const { t, mcp } = await setup();

    const accepted = await mcp("accept_config_change", { id: "cc-1" });

    expect(accepted.isError).toBe(false);
    expect(accepted.data).toMatchObject({ queued: true, pullRequest: null });
    expect(t.host.proposals).toEqual([]);
    const read = await mcp("list_config_changes", { id: "cc-1" });
    expect(read.data.changes[0]).toMatchObject({ status: "pending", prOpening: { error: null } });
    const again = await mcp("accept_config_change", { id: "cc-1" });
    expect(again.isError).toBe(true);
    expect(again.text).toContain("being opened");
  });

  it("GivenAnUnknownChange_WhenReadById_Then422", async () => {
    const { rest } = await setup();
    expect((await rest("GET", "/api/config-changes/nope")).status).toBe(422);
  });
});
