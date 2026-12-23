import {
  IMPROVE_RUN_READ_LIMITS,
  ImproveProblem,
  InMemoryImproveRunStore,
  InMemoryOAuthGrantStore,
} from "@andy/contracts";
import { improveRunFixture } from "@andy/contracts/testing";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { REPO, createdApp, githubApp } from "./github/test-app";
import { ClientMetadataResolver } from "./mcp/client-metadata";
import { mcpCaller } from "./mcp/test-client";
import type { ProjectAccess } from "./project-access";

/** AI-1119: Improve runs over REST and MCP, in-process (ADR-0148 parity): the same reads. */

const PUBLIC_URL = "http://localhost";

const problem = ImproveProblem.parse({
  source: "failure_causes",
  key: "timeout",
  title: "Build tasks time out",
  evidence: "7 timeouts in 2 weeks: TRL-1, TRL-2",
  change: "adds a check that fails on a missing timeout",
  expectedSignal: "fewer timeout failures",
  pullRequest: { repo: REPO, number: 42 },
});

async function setup(projectAccess?: ProjectAccess) {
  const grants = new InMemoryOAuthGrantStore();
  const improveRuns = new InMemoryImproveRunStore();
  const t = githubApp(
    {},
    {
      mcp: { publicUrl: PUBLIC_URL, grants, clients: new ClientMetadataResolver() },
      improveRuns,
      ...(projectAccess ? { projectAccess } : {}),
    },
  );
  await t.connections.save({ ...createdApp, connectedAt: "2026-11-03T00:00:00Z" });
  const project = await t.tracker.createProject({ name: "Trail log", key: "TRL", repos: [REPO] });
  const other = await t.tracker.createProject({ name: "Other", key: "OTH", repos: [] });
  const mcp = await mcpCaller(t.app, grants, `${PUBLIC_URL}/mcp`);
  const rest = async (path: string) => {
    const res = await t.call(path, {});
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- assertions read the JSON freely
    return { status: res.status, json: (await res.json()) as any };
  };
  return { mcp, rest, project, other, improveRuns };
}

describe("Improve runs over MCP and REST (AI-1119)", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  it("GivenARun_WhenReadOnBothSides_ThenTheSameRunsProblemsEvidenceAndPrLinks", async () => {
    const { mcp, rest, project, improveRuns } = await setup();
    await improveRuns.put(improveRunFixture({ projectId: project.id, problems: [problem] }));

    const viaRest = await rest(`/api/projects/${project.id}/improve-runs`);
    expect(viaRest.status).toBe(200);
    expect(viaRest.json.runs[0].problems[0]).toMatchObject({
      evidence: problem.evidence,
      pullRequest: { url: `https://github.com/${REPO}/pull/42` },
    });
    expect((await mcp("improve_runs", { project: "TRL" })).data).toEqual(viaRest.json);

    const all = await rest("/api/improve-runs");
    expect(all.json).toEqual((await mcp("improve_runs", {})).data.projects);
    expect(all.json.map((p: { projectKey: string }) => p.projectKey)).toEqual(["TRL", "OTH"]);
  });

  it("GivenMoreRunsThanTheCap_WhenRead_ThenAtMostTheCapAndMoreIsSaid", async () => {
    const { rest, project, improveRuns } = await setup();
    for (let i = 0; i <= IMPROVE_RUN_READ_LIMITS.project; i++) {
      const week = new Date(Date.UTC(2026, 11, 21 - 7 * i)).toISOString().slice(0, 10);
      await improveRuns.put(improveRunFixture({ projectId: project.id, week }));
    }
    const read = await rest(`/api/projects/${project.id}/improve-runs`);
    expect(read.json.runs).toHaveLength(IMPROVE_RUN_READ_LIMITS.project);
    expect(read.json.more).toBe(true);
  });

  it("GivenACallerWhoCantReadAProject_WhenRead_ThenRefusedAndLeftOutOfTheList", async () => {
    let readable = "";
    const access: ProjectAccess = { canRead: async (_, id) => id === readable };
    const { mcp, rest, project, other, improveRuns } = await setup(access);
    readable = other.id;
    await improveRuns.put(improveRunFixture({ projectId: project.id, problems: [problem] }));
    await improveRuns.put(improveRunFixture({ projectId: other.id }));

    const refused = await mcp("improve_runs", { project: "TRL" });
    expect(refused).toMatchObject({ isError: true, text: expect.stringMatching(/not found/) });
    expect(refused.data).toBeUndefined();
    expect((await rest(`/api/projects/${project.id}/improve-runs`)).status).toBe(404);

    const viaMcp = (await mcp("improve_runs", {})).data.projects;
    expect(viaMcp.map((p: { projectId: string }) => p.projectId)).toEqual([other.id]);
    expect(viaMcp[0].runs).toHaveLength(1);
    expect((await rest("/api/improve-runs")).json).toEqual(viaMcp);
  });
});
