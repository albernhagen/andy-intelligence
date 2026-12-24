import { describe, expect, it, vi } from "vitest";
import { chatReadDeps, chatReadTools } from "./chat-read-tools";
import type { ToolServices } from "./mcp/tool-deps";
import { ownerOnlyAccess } from "./project-access";

/** AI-648: the chat's read tools switch off every write path their MCP handlers have. */

describe("chatReadDeps", () => {
  it("GivenAlertsReadThroughBumps_ThenTheChatReadsThePlainReaderAndStartsNoBump", async () => {
    const plain = { read: vi.fn() };
    const bumps = { read: vi.fn() };
    const services = {
      dependencyAlerts: bumps,
      alertCounts: plain,
      dependencyBumps: { start: vi.fn() },
      catchUps: { start: vi.fn() },
    } as unknown as ToolServices;
    const deps = chatReadDeps(services, "user:andy", ownerOnlyAccess());
    expect(deps.dependencyAlerts).toBe(plain);
    expect(deps.dependencyBumps).toBeNull();
    expect(deps.catchUps).toBeNull();
    expect(deps.actor).toBe("user:andy");
  });
});

describe("chatReadTools", () => {
  it("GivenAToolNotOnTheList_WhenCalled_ThenAnErrorAndNothingRuns", async () => {
    const tools = chatReadTools({} as unknown as ToolServices, "user:andy", ownerOnlyAccess());
    // Without the services' readers only the always-registered tools are offered.
    expect(tools.tools.map((t) => t.name)).not.toContain("answer_question");
    expect(await tools.call("answer_question", { questionId: "q", answer: "yes" })).toEqual({
      text: "no read tool answer_question",
      isError: true,
    });
  });
});
