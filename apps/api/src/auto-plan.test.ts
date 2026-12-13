import {
  InMemoryEpicBreakdownStore,
  InMemoryMilestoneStore,
  InMemoryOAuthGrantStore,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { REPO, createdApp, githubApp } from "./github/test-app";
import { ClientMetadataResolver } from "./mcp/client-metadata";
import { mcpCaller } from "./mcp/test-client";

/**
 * AI-546: auto-plan over REST and MCP, in-process: a sweep starts a plan-epic task, as `system`,
 * for each epic of the current approved milestone with no tickets and no breakdown; once a day.
 */

const PUBLIC_URL = "http://localhost";

async function setup({ autoPlan = true, approved = true } = {}) {
  const grants = new InMemoryOAuthGrantStore();
  const milestones = new InMemoryMilestoneStore();
  const t = githubApp(
    {},
    {
      mcp: { publicUrl: PUBLIC_URL, grants, clients: new ClientMetadataResolver() },
      milestones,
      epicBreakdowns: new InMemoryEpicBreakdownStore(),
    },
  );
  await t.connections.save({ ...createdApp, connectedAt: "2026-11-03T00:00:00Z" });
  const project = await t.tracker.createProject({ name: "Trail log", key: "TRL", repos: [REPO] });
  await t.tracker.updateProject(project.id, { runsAtOnce: 4, autoPlan });
  const epic = await t.tracker.createTicket(
    project.id,
    { type: "epic", title: "Log runs", outcome: "Andy logs a run." },
    "andy",
  );
  await milestones.create({
    id: "m1",
    projectId: project.id,
    name: "M1: Log runs",
    outcome: "Andy logs a run.",
    order: 0,
    status: approved ? "approved" : "not_reviewed",
    createdAt: "2026-11-25T00:00:00.000Z",
    updatedAt: "2026-11-25T00:00:00.000Z",
  });
  await t.tracker.updateTicket(project.id, epic.id, { fields: { milestoneId: "m1" } }, "andy");
  const mcp = await mcpCaller(t.app, grants, `${PUBLIC_URL}/mcp`);
  const sweep = async () => {
    const res = await t.call(`/api/projects/${project.id}/auto-plan`, { method: "POST" });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- assertions read the JSON freely
    return { status: res.status, json: (await res.json()) as any };
  };
  return { t, mcp, sweep, project, epic };
}

describe("auto-plan over REST and MCP (AI-546)", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  it("GivenAnEmptyEpicInTheCurrentMilestone_WhenSwept_ThenItsBreakdownStartsOnceAsSystem", async () => {
    const { t, sweep, project, epic } = await setup();

    const first = await sweep();
    expect(first.status).toBe(200);
    expect(first.json).toMatchObject({
      skipped: null,
      started: [{ target: `breakdown:${epic.id}`, label: `tickets for ${epic.key}: Log runs` }],
      failed: [],
      held: 0,
    });
    const [run] = await t.runs.listActive(project.id);
    expect(run).toMatchObject({ ticketId: epic.id, step: "plan-epic" });
    expect(t.host.workflowRuns.size).toBe(1);

    const again = await sweep();
    expect(again.json.started).toEqual([]);
    expect(t.host.workflowRuns.size).toBe(1);
  });

  it("GivenAMilestoneNotApproved_WhenSwept_ThenNothingStarts", async () => {
    const { t, sweep } = await setup({ approved: false });
    expect((await sweep()).json).toMatchObject({ started: [], failed: [] });
    expect(t.host.workflowRuns.size).toBe(0);
  });

  it("GivenAutoPlanOff_WhenSetOverMcpAndRunOverMcp_ThenItStartsAndSettingsShowIt", async () => {
    const { t, mcp, sweep } = await setup({ autoPlan: false });
    expect((await sweep()).json.skipped).toBe("off");

    const set = await mcp("set_setting", { project: "TRL", setting: "autoPlan", value: true });
    expect(set.isError).toBe(false);
    expect(set.text).toContain('"autoPlan": true');
    const settings = await mcp("get_project_settings", { project: "TRL" });
    expect(settings.text).toContain('"autoPlan": true');

    const ran = await mcp("run_auto_plan", { project: "TRL" });
    expect(ran.isError).toBe(false);
    expect(ran.text).toContain("breakdown:");
    expect(t.host.workflowRuns.size).toBe(1);
  });

  it("GivenAPausedProject_WhenSwept_ThenSkipped", async () => {
    const { t, sweep, project } = await setup();
    await t.tracker.updateProject(project.id, { paused: true });
    expect((await sweep()).json.skipped).toBe("paused");
  });

  it("GivenACurrentMilestoneWithNoEpicsAndChatOff_WhenSwept_ThenTheDraftFailsWithWhyAndIsTriedAgain", async () => {
    const { t, sweep, project, epic } = await setup();
    await t.tracker.updateTicket(project.id, epic.id, { fields: { milestoneId: null } }, "andy");

    const first = await sweep();
    expect(first.json.started).toEqual([]);
    expect(first.json.failed).toEqual([
      expect.objectContaining({ target: "interview:m1", reason: expect.stringContaining("chat") }),
    ]);
    // The claim went back: the next pass tries again.
    expect((await sweep()).json.failed).toHaveLength(1);
  });
});
