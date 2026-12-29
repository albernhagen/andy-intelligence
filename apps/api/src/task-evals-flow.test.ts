import {
  InMemoryModelCatalogStore,
  InMemoryOAuthGrantStore,
  InMemoryTaskEvalStore,
} from "@andy/contracts";
import { DEFAULT_MODEL_CATALOG, aliasEvalView, refreshCatalog } from "@andy/domain";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { REPO, createdApp, githubApp } from "./github/test-app";
import { ClientMetadataResolver } from "./mcp/client-metadata";
import { mcpCaller } from "./mcp/test-client";

/**
 * AI-700 (ADR-0245): task evals over REST and MCP, in-process (ADR-0148 parity): the same start
 * and the same reads. The case lives in the platform repo; its task is dispatched as an agent run.
 */

const PUBLIC_URL = "http://localhost";
const sha = (c: string) => c.repeat(40);
const evalCase = {
  id: "build-ai-cost",
  step: "build",
  project: "AI",
  why: "A small build with tests.",
  baseSha: sha("a"),
  knownGoodSha: sha("b"),
  ticket: { key: "AI-424", title: "Show cost on tickets", size: "S" },
};

async function setup() {
  const grants = new InMemoryOAuthGrantStore();
  const store = new InMemoryTaskEvalStore();
  const modelCatalogStore = new InMemoryModelCatalogStore();
  const t = githubApp(
    {},
    {
      mcp: { publicUrl: PUBLIC_URL, grants, clients: new ClientMetadataResolver() },
      taskEvals: store,
      modelCatalogStore,
    },
  );
  await t.connections.save({ ...createdApp, connectedAt: "2026-11-03T00:00:00Z" });
  const project = await t.tracker.createProject({ name: "AI", key: "AI", repos: [REPO] });
  await t.tracker.updateProject(project.id, { buildEnabled: true, runsAtOnce: 2 });
  t.host.files.set("platform/evals/tasks/build-ai-cost.json", JSON.stringify(evalCase));
  const mcp = await mcpCaller(t.app, grants, `${PUBLIC_URL}/mcp`);
  return { t, mcp, store, project, modelCatalogStore };
}

describe("Task evals over MCP and REST (AI-700)", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  it("GivenACaseFile_WhenStartedOverRest_ThenItsTaskIsDispatchedAndBothSidesReadTheSameRun", async () => {
    const { t, mcp } = await setup();

    const res = await t.call("/api/task-evals", {
      method: "POST",
      body: JSON.stringify({ cases: [] }),
    });
    expect(res.status).toBe(200);
    const run = (await res.json()) as { id: string; cases: { state: string; runId: string }[] };
    expect(run.cases).toMatchObject([{ state: "running" }]);
    const dispatched = [...t.host.workflowRuns.values()];
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]).toMatchObject({ repo: REPO, workflow: "agent-run.yml" });
    expect(dispatched[0]!.inputs.run_id).toBe(run.cases[0]!.runId);

    const viaRest = (await (await t.call("/api/task-evals")).json()) as { runs: unknown[] };
    const viaMcp = await mcp("task_evals", {});
    expect(viaMcp.data).toEqual(viaRest);
    expect(viaRest.runs).toHaveLength(1);

    // A second start while the first runs is refused on both sides.
    const again = await t.call("/api/task-evals", {
      method: "POST",
      body: JSON.stringify({ cases: [] }),
    });
    expect(again.status).toBe(409);
    const viaMcpAgain = await mcp("start_task_evals", {});
    expect(viaMcpAgain.isError).toBe(true);
    expect(viaMcpAgain.text).toMatch(/already in flight/);
  });

  it("GivenAnUnknownCaseOverMcp_WhenStarted_ThenRefusedAndNothingRuns", async () => {
    const { t, mcp, store } = await setup();
    const out = await mcp("start_task_evals", { cases: ["nope"] });
    expect(out.isError).toBe(true);
    expect(out.text).toMatch(/no eval case named nope/);
    expect(await store.listRecent(5)).toEqual([]);
    expect(t.host.workflowRuns.size).toBe(0);
  });

  it("GivenABranchThePlatformRepoHasNotOverMcp_WhenStarted_ThenRefusedSayingWhyAndNothingRuns", async () => {
    const { t, mcp, store } = await setup();
    const out = await mcp("start_task_evals", { branch: "someone/fork-branch" });
    expect(out.isError).toBe(true);
    expect(out.text).toMatch(/no branch someone\/fork-branch on .*never one from a fork/);
    expect(await store.listRecent(5)).toEqual([]);
    expect(t.host.workflowRuns.size).toBe(0);
  });

  it("GivenAComparisonWithAPerUseRoute_WhenStartedOverMcpOrRest_ThenBothRefuseWithTheSameReason (AI-1193)", async () => {
    const { t, mcp, store } = await setup();
    const configurations = [
      { name: "sub", build: { model: "sonnet" } },
      { name: "api", build: { provider: "claude-api", model: "opus" } },
    ];
    const out = await mcp("start_task_evals", { configurations });
    expect(out.isError).toBe(true);
    expect(out.text).toMatch(/configuration api's build route \(claude-api\) bills per use/);
    const res = await t.call("/api/task-evals", {
      method: "POST",
      body: JSON.stringify({ cases: [], configurations }),
    });
    expect(res.status).toBe(422);
    expect(JSON.stringify(await res.json())).toMatch(/configuration api's build route/);
    expect(await store.listRecent(5)).toEqual([]);
    expect(t.host.workflowRuns.size).toBe(0);
  });

  it("GivenTwoConfigurationsOverMcp_WhenStarted_ThenEachRunsTheCaseOnItsModelAndRestReadsTheSame (AI-1193)", async () => {
    const { t, mcp } = await setup();
    const out = await mcp("start_task_evals", {
      configurations: [
        { name: "opus-high", build: { model: "opus", effort: "high" } },
        { name: "sonnet", build: { model: "sonnet" } },
      ],
    });
    expect(out.isError).toBeFalsy();
    const run = out.data as { cases: { configuration: string; model: string; effort: string }[] };
    expect(run.cases.map((c) => [c.configuration, c.model, c.effort])).toEqual([
      ["opus-high", "opus", "high"],
      ["sonnet", "sonnet", null],
    ]);
    const viaRest: unknown = await (await t.call("/api/task-evals")).json();
    expect((await mcp("task_evals", {})).data).toEqual(viaRest);
  });

  it("GivenAMovedVersionWithItsEvalRun_WhenTheCatalogIsReadOverMcp_ThenItsModelCarriesTheWebsComparison", async () => {
    const { t, mcp, modelCatalogStore } = await setup();
    const res = await t.call("/api/task-evals", {
      method: "POST",
      body: JSON.stringify({ cases: [] }),
    });
    const run = (await res.json()) as { id: string };
    // AI-703: the weekly refresh moved fable and noted the run it started on the new version.
    const moved = refreshCatalog(DEFAULT_MODEL_CATALOG, ["claude-fable-5-3"], new Date());
    const note = { runId: run.id, note: null };
    moved.catalog.models["claude-fable-5-3"] = {
      ...moved.catalog.models["claude-fable-5-3"]!,
      eval: note,
    };
    await modelCatalogStore.put(moved.catalog, null);

    const web = (await (await t.call("/api/task-evals")).json()) as { runs: never[] };
    const { data } = await mcp("get_model_catalog", {});
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- assertions read the JSON freely
    const fable = (data.models as any[]).find((m) => m.id === "claude-fable-5-3");
    expect(fable.eval).toEqual(aliasEvalView(note, web.runs[0]!));
    expect(fable.eval).toMatchObject({
      state: "running",
      line: "Eval run in progress: 0 of 1 cases done.",
    });
  });

  it("GivenPastTasks_WhenAddedAsCasesOverRestAndMcp_ThenBothAddThemAndRefuseTheSameWay (AI-1195)", async () => {
    const { t, mcp, store, project } = await setup();
    const ticket = await t.tracker.createTicket(
      project.id,
      { type: "feature", title: "Board" },
      "andy",
    );
    const ended = async (startSha: string | null) => {
      const r = await t.runs.create({
        projectId: project.id,
        ticketId: ticket.id,
        step: "build",
        route: { harness: "claude-code", provider: "claude-sub", model: "sonnet" },
        tier: null,
      });
      return t.runs.update(r.id, { status: "succeeded", startSha }, ["queued"]);
    };
    const a = await ended(sha("c"));
    const b = await ended(sha("d"));
    const none = await ended(null);

    const res = await t.call(`/api/projects/${project.id}/runs/${a.id}/eval-case`, {
      method: "POST",
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      case: { source: "agent_task", runId: a.id, baseSha: sha("c"), state: "active" },
      retired: [],
    });
    const viaMcp = await mcp("add_task_eval_case", { project: "AI", runId: b.id });
    expect(viaMcp.isError).toBeFalsy();
    expect(viaMcp.data).toMatchObject({ case: { runId: b.id, baseSha: sha("d") } });

    const refused = await t.call(`/api/projects/${project.id}/runs/${none.id}/eval-case`, {
      method: "POST",
    });
    expect(refused.status).toBe(422);
    expect(JSON.stringify(await refused.json())).toMatch(/no recorded starting commit/);
    const refusedMcp = await mcp("add_task_eval_case", { project: "AI", runId: none.id });
    expect(refusedMcp.isError).toBe(true);
    expect(refusedMcp.text).toMatch(/no recorded starting commit/);
    expect((await store.listCandidates(10)).map((c) => c.runId).sort()).toEqual(
      [a.id, b.id].sort(),
    );
  });
});
