import { InMemoryProjectVersions, InMemoryRunStore, InMemoryWorkTracker } from "@andy/contracts";
import { countReads } from "@andy/contracts/testing";
import { describe, expect, it, vi } from "vitest";
import { parseAllowList } from "./auth";
import { ownerOnlyAccess } from "./project-access";
import { createServices } from "./services";

/** AI-813: the services' tracker serves full ticket lists from the shared snapshot. */
async function services(withVersions: boolean) {
  vi.spyOn(console, "log").mockImplementation(() => {});
  const raw = new InMemoryWorkTracker();
  await raw.createProject({ name: "A", key: "AI" });
  for (let i = 0; i < 40; i++)
    await raw.createTicket("ai", { title: `T${i}`, type: "chore" }, "andy");
  const tracker = countReads(raw);
  const s = createServices({
    projectAccess: ownerOnlyAccess(),
    verifier: { verify: () => Promise.reject(new Error("unused")) },
    allowedEmails: parseAllowList("andy@example.com"),
    version: "test",
    webConfig: { firebaseApiKey: "k", firebaseAuthDomain: "d", projectId: "p" },
    tracker: tracker.store,
    runs: new InMemoryRunStore(),
    ...(withVersions ? { projectVersions: new InMemoryProjectVersions() } : {}),
  });
  return { s, tracker };
}

describe("ticket lists through the services (AI-813)", () => {
  it("GivenVersions_WhenAFullListIsReadTwice_ThenTheSecondReadsNoTicket", async () => {
    const { s, tracker } = await services(true);
    expect(await s.deps.tracker.listTickets("ai")).toHaveLength(40);
    tracker.reset();
    expect(await s.deps.tracker.listTickets("ai")).toHaveLength(40);
    expect(tracker.reads()).toBe(0);
    vi.restoreAllMocks();
  });

  it("GivenNoVersions_WhenAFullListIsRead_ThenItReadsTheStoreEachTime", async () => {
    const { s, tracker } = await services(false);
    await s.deps.tracker.listTickets("ai");
    tracker.reset();
    await s.deps.tracker.listTickets("ai");
    expect(tracker.reads()).toBe(40);
    vi.restoreAllMocks();
  });
});
