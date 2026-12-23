import { InMemoryWorkTracker, type Ticket } from "@andy/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppDeps } from "./app";
import type { TokenVerifier } from "./auth";
import { mcpCaller } from "./mcp/test-client";
import type { ProjectAccess } from "./project-access";
import { fullApp } from "./registry-snapshot";

/** AI-1150 (ADR-0519): the urgent mark through the ticket routes and MCP `edit_ticket`. */

const verifier: TokenVerifier = {
  verify(token) {
    if (token !== "andy") return Promise.reject(new Error("bad token"));
    return Promise.resolve({ uid: "andy", email: "andy@example.com", emailVerified: true });
  },
};

async function seeded(overrides: Partial<AppDeps> = {}) {
  const tracker = new InMemoryWorkTracker();
  await tracker.createProject({ key: "AI", name: "andy-intelligence", repos: [] });
  const { app, grants } = fullApp({ verifier, tracker, ...overrides });
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await app.request(`http://localhost${path}`, {
      method,
      headers: { authorization: "Bearer andy", "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json()) as Ticket };
  };
  return { app, grants, tracker, call };
}

afterEach(() => vi.restoreAllMocks());

describe("urgent mark over the API (AI-1150)", () => {
  it("GivenTheTicketRoutes_WhenATicketIsCreatedUrgentThenCleared_ThenEachIsSavedAndReadBack", async () => {
    const { call } = await seeded();
    const created = await call("POST", "/api/projects/ai/tickets", { title: "Hot", urgent: true });
    expect(created.json.urgent).toBe(true);

    const cleared = await call("PATCH", `/api/projects/ai/tickets/${created.json.id}`, {
      urgent: false,
    });
    expect(cleared.status).toBe(200);
    expect((await call("GET", `/api/tickets/${created.json.key}`)).json.urgent).toBe(false);
  });

  it("GivenMcp_WhenEditTicketSetsAndClearsTheMark_ThenItIsAppliedAndStatusReadsIt", async () => {
    const { app, grants, tracker, call } = await seeded();
    const created = (await call("POST", "/api/projects/ai/tickets", { title: "Hot" })).json;
    const callTool = await mcpCaller(app, grants, "http://localhost/mcp");

    const set = await callTool("edit_ticket", { ticket: created.key, urgent: true });
    expect(set.isError).toBe(false);
    expect(set.data.ticket.urgent).toBe(true);
    expect((await callTool("status", { ticket: created.key })).data.ticket.urgent).toBe(true);

    await callTool("edit_ticket", { ticket: created.key, urgent: false });
    expect((await tracker.getTicket("ai", created.id))?.urgent).toBe(false);
    const changes = (await tracker.listEvents("ai", created.id)).filter(
      (e) => e.kind === "fields_changed" && "urgent" in (e.data.diff as object),
    );
    expect(changes.map((e) => e.actor)).toEqual(["user:andy", "user:andy"]);
  });

  it("GivenACallerWithoutProjectAccess_WhenEditTicketSetsTheMark_ThenNotFoundAndNothingChanges", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const refuse: ProjectAccess = { canRead: () => Promise.resolve(false) };
    const { app, grants, tracker } = await seeded({ projectAccess: refuse });
    const ticket = await tracker.createTicket("ai", { title: "Hot" }, "andy");
    const callTool = await mcpCaller(app, grants, "http://localhost/mcp");

    const result = await callTool("edit_ticket", { ticket: ticket.key, urgent: true });

    expect(result).toMatchObject({ isError: true, text: `ticket not found: ${ticket.key}` });
    expect((await tracker.getTicket("ai", ticket.id))?.urgent).toBe(false);
  });
});
