import { describe, expect, it } from "vitest";
import { buildProject, buildTicket } from "../ports/work-tracker-support";
import { Project, ProjectSettings, Ticket } from "../index";

/**
 * AI-767: the Runs on setting is gone; every agent task runs on Actions. Projects and tickets
 * stored with `executor` (`actions` or `local`) still load: the field is dropped on read.
 */
describe("stored executor", () => {
  const AT = new Date("2026-12-11T00:00:00.000Z");
  const project = buildProject({ name: "AI", key: "AI" });

  it("GivenAProjectStoredWithExecutorLocal_WhenRead_ThenItLoadsWithoutIt", () => {
    const parsed = Project.parse({ ...project, executor: "local" });
    expect(parsed).not.toHaveProperty("executor");
    expect(parsed.key).toBe("AI");
  });

  it("GivenATicketStoredWithAnExecutorOverride_WhenRead_ThenItLoadsWithoutIt", () => {
    const { ticket } = buildTicket(project, 1, { title: "Board" }, "system", AT);
    const stored = { ...ticket, overrides: { tier: "fast", executor: "local" } };
    const parsed = Ticket.parse(stored);
    expect(parsed.overrides).toEqual({ tier: "fast" });
  });

  it("GivenExecutor_WhenSetAsASetting_ThenRejected", () => {
    expect(ProjectSettings.safeParse({ executor: "local" }).success).toBe(false);
  });
});
