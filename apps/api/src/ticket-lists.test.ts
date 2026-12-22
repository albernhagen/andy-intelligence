import {
  InMemoryProjectVersions,
  InMemoryRunStore,
  InMemoryTicketSnapshotStore,
  InMemoryWorkTracker,
  type TicketSnapshotStore,
  type WorkTracker,
} from "@andy/contracts";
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

/** AI-903: one service instance as a Cloud Run instance sees it, over shared stores. */
function instance(
  tracker: WorkTracker,
  versions: InMemoryProjectVersions,
  snaps: TicketSnapshotStore,
) {
  return createServices({
    projectAccess: ownerOnlyAccess(),
    verifier: { verify: () => Promise.reject(new Error("unused")) },
    allowedEmails: parseAllowList("andy@example.com"),
    version: "test",
    webConfig: { firebaseApiKey: "k", firebaseAuthDomain: "d", projectId: "p" },
    tracker,
    runs: new InMemoryRunStore(),
    projectVersions: versions,
    ticketSnapshots: snaps,
  });
}

describe("stored ticket snapshots through the services (AI-903)", () => {
  it("GivenAStoredSnapshot_WhenANewInstanceListsEveryTicket_ThenItReadsOnlyTheChanges", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    let at = Date.parse("2026-12-01T00:00:00.000Z");
    const raw = new InMemoryWorkTracker(() => new Date(at));
    await raw.createProject({ name: "A", key: "AI" });
    for (let i = 0; i < 39; i++)
      await raw.createTicket("ai", { title: `T${i}`, type: "chore" }, "andy");
    at += 10 * 60_000;
    await raw.createTicket("ai", { title: "Latest", type: "chore" }, "andy");
    const tracker = countReads(raw);
    const versions = new InMemoryProjectVersions();
    const snaps = new InMemoryTicketSnapshotStore();

    expect(
      await instance(tracker.store, versions, snaps).deps.tracker.listTickets("ai"),
    ).toHaveLength(40);
    expect(tracker.reads()).toBe(40);
    tracker.reset();
    // A deploy: the next instance starts empty but finds the stored snapshot.
    expect(
      await instance(tracker.store, versions, snaps).deps.tracker.listTickets("ai"),
    ).toHaveLength(40);
    // Only the tickets changed since the stored newest, less the overlap: the latest one.
    expect(tracker.reads()).toBe(1);
    vi.restoreAllMocks();
  });
});

describe("ticket lists through the services (AI-813)", () => {
  it("GivenVersions_WhenAFullListIsReadTwice_ThenTheSecondReadsNoTicket", async () => {
    const { s, tracker } = await services(true);
    expect(await s.deps.tracker.listTickets("ai")).toHaveLength(40);
    tracker.reset();
    expect(await s.deps.tracker.listTickets("ai")).toHaveLength(40);
    expect(tracker.reads()).toBe(0);
    vi.restoreAllMocks();
  });

  it("GivenAWarmSnapshot_WhenAutopilotListsTicketsNeedingAttention_ThenItReadsNoTicket", async () => {
    // AI-949: Autopilot's scans after every finished task read the whole project each time.
    const { s, tracker } = await services(true);
    await s.deps.tracker.listTickets("ai");
    tracker.reset();
    await s.deps.tracker.listTickets("ai", { needsAttention: true, archived: false });
    expect(tracker.reads()).toBe(0);
    vi.restoreAllMocks();
  });

  it("GivenAWarmSnapshot_WhenTheRefineDispatcherListsUpNext_ThenItReadsNoTicket", async () => {
    // AI-957: the dispatcher listed Up next (about 180 tickets) after every agent task.
    const { s, tracker } = await services(true);
    await s.deps.tracker.listTickets("ai");
    tracker.reset();
    await s.deps.tracker.listTickets("ai", { upNext: true });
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
