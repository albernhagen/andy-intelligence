import { InMemoryOAuthGrantStore, type RunStep } from "@andy/contracts";
import { DEFAULT_ROUTE } from "@andy/domain";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { describe, expect, it } from "vitest";
import { PUBLIC_URL, REPO, createdApp, githubApp } from "../github/test-app";
import { ClientMetadataResolver } from "./client-metadata";
import { mcpCaller } from "./test-client";
import { registerHistoryTools } from "./tools-history";
import { run, type ToolDeps } from "./tool-deps";

/**
 * AI-1176: MCP `run_log`, the end of one agent task's log, read from the code host. Checks
 * project access and whether the task has a log before any code host call.
 */

async function setup(opts: { connected?: boolean } = {}) {
  const grants = new InMemoryOAuthGrantStore();
  const t = githubApp(
    {},
    { mcp: { publicUrl: PUBLIC_URL, grants, clients: new ClientMetadataResolver() } },
  );
  if (opts.connected ?? true) {
    await t.connections.save({ ...createdApp, connectedAt: "2026-12-23T00:00:00Z" });
  }
  await t.tracker.createProject({ name: "Medi", key: "MEDI", repos: [REPO] });
  await t.tracker.createProject({ name: "Ops", key: "OPS", repos: [] });
  const ticket = await t.tracker.createTicket("medi", { title: "Add login" }, "andy");
  const task = async (projectId: string, externalId: string | null, step: RunStep = "build") => {
    const created = await t.runs.create({
      projectId,
      ticketId: projectId === "medi" ? ticket.id : null,
      step,
      route: DEFAULT_ROUTE,
      tier: null,
      deadline: null,
      prompt: "go",
      maxTurns: 1,
    });
    if (!externalId) return created;
    return t.runs.update(
      created.id,
      { status: "failed", executor: { repo: REPO, ref: "w", externalId } },
      ["queued"],
    );
  };
  const call = await mcpCaller(t.app, grants, `${PUBLIC_URL}/mcp`);
  return { ...t, call, ticket, task };
}

describe("run_log (AI-1176)", () => {
  it("GivenATaskThatRanOnGitHub_WhenRead_ThenItsLast200LinesComeBackAndNothingChanges", async () => {
    const s = await setup();
    const t = await s.task("medi", "55");
    s.host.runLogs.logs.set(
      "55",
      Array.from(
        { length: 300 },
        (_, i) => `log line ${i} ${"z".repeat(i === 299 ? 700 : 0)}`,
      ).join("\n"),
    );
    const before = await s.tracker.listEvents("medi", s.ticket.id);

    const res = await s.call("run_log", { project: "medi", runId: t.id });
    expect(res.isError).toBeFalsy();
    const data = res.data as { runId: string; step: string; status: string; log: string };
    expect(data).toMatchObject({ runId: t.id, step: "build", status: "failed" });
    const lines = data.log.split("\n");
    expect(lines).toHaveLength(200);
    expect(lines[0]).toBe("log line 100 ");
    expect(lines.at(-1)).toMatch(/^log line 299 z+… \(cut\)$/);
    expect(lines.at(-1)!.length).toBe(500 + "… (cut)".length);
    expect(data.log.length).toBeLessThanOrEqual(20_000);
    expect(s.host.runLogs.reads).toEqual(["55"]);

    expect(await s.runs.get(t.id)).toEqual(t);
    expect(await s.tracker.listEvents("medi", s.ticket.id)).toEqual(before);
  });

  it("GivenAnotherProjectsOrAnUnknownTask_WhenRead_ThenNotFoundAndGitHubIsNotCalled", async () => {
    const s = await setup();
    const ops = await s.task("ops", "77");
    s.host.runLogs.logs.set("77", "secret ops log");

    const cross = await s.call("run_log", { project: "MEDI", runId: ops.id });
    expect(cross.isError).toBe(true);
    expect(cross.text).toContain("not found");
    const missing = await s.call("run_log", { project: "MEDI", runId: "nope" });
    expect(missing.isError).toBe(true);
    expect(missing.text).toContain("not found");
    expect(s.host.runLogs.reads).toEqual([]);
  });

  it("GivenATaskThatNeverRanOnGitHubOrAChatTurn_WhenRead_ThenNoLogAndGitHubIsNotCalled", async () => {
    const s = await setup();
    const queued = await s.task("medi", null);
    const chat = await s.task("medi", "56", "chat");
    for (const t of [queued, chat]) {
      const res = await s.call("run_log", { project: "MEDI", runId: t.id });
      expect(res.isError).toBe(true);
      expect(res.text).toContain("has no log");
    }
    expect(s.host.runLogs.reads).toEqual([]);
  });

  it("GivenNoCodeHostOrAFailedRead_WhenRead_ThenAnErrorSaysTheLogCouldntBeRead", async () => {
    const off = await setup({ connected: false });
    const t1 = await off.task("medi", "55");
    off.host.runLogs.logs.set("55", "never read");
    const notConnected = await off.call("run_log", { project: "MEDI", runId: t1.id });
    expect(notConnected).toMatchObject({ isError: true });
    expect(notConnected.text).toContain("couldn't be read");
    expect(off.host.runLogs.reads).toEqual([]);

    const on = await setup();
    const t2 = await on.task("medi", "58");
    // No log stored for 58: the code host answers null.
    const gone = await on.call("run_log", { project: "MEDI", runId: t2.id });
    expect(gone).toMatchObject({ isError: true });
    expect(gone.text).toContain("couldn't be read");
  });

  it("GivenACodeHostThatThrows_WhenRead_ThenAnErrorResultNotAThrow", async () => {
    const tools = new Map<string, { annotations: object; handler: (a: unknown) => unknown }>();
    const server = {
      registerTool: (name: string, config: { annotations: object }, handler: never) =>
        tools.set(name, { annotations: config.annotations, handler }),
    } as unknown as McpServer;
    const task = {
      id: "r1",
      step: "build",
      status: "failed",
      executor: { repo: REPO, ref: "w", externalId: "9" },
    };
    const deps = {
      service: {},
      runs: { get: async () => task },
      runLogs: { workflowRunLog: () => Promise.reject(new Error("boom")) },
    } as unknown as Pick<ToolDeps, "service" | "runs" | "runLogs">;
    registerHistoryTools(server, deps, run);

    const tool = tools.get("run_log")!;
    expect(tool.annotations).toEqual({ readOnlyHint: true, openWorldHint: true });
    const result = (await tool.handler({ project: "MEDI", runId: "r1" })) as {
      isError?: boolean;
      content: Array<{ text: string }>;
    };
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain("couldn't be read");
  });
});
