import { InMemoryFileLeaseStore, InMemoryWorkTracker, type Ticket } from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { FileLeases } from "./file-leases";
import { LEASE_RELEASED_PREFIX, flagFixCap } from "./fix-cap-flag";
import { FRESH_BUILD_PREFIX } from "./fresh-build-marks";

const NOW = new Date("2026-12-22T12:00:00.000Z");
const words = () => "checks still fail on PR #7 after 2 fix tasks (ci).";

describe("flagFixCap releases a spent ticket's file lease (AI-1063)", () => {
  let tracker: InMemoryWorkTracker;
  let leases: FileLeases;
  let projectId: string;
  let ticket: Ticket;

  const releaseComments = async () =>
    (await tracker.listEvents(projectId, ticket.id)).filter(
      (e) => e.kind === "comment" && (e.body ?? "").startsWith(LEASE_RELEASED_PREFIX),
    );
  const spendFreshBuild = () =>
    tracker.addComment(
      projectId,
      ticket.id,
      `${FRESH_BUILD_PREFIX} for PR #6's red checks.`,
      "system",
    );
  const takeLease = () =>
    leases.acquire(projectId, {
      ticketId: ticket.id,
      ticketKey: ticket.key,
      paths: ["apps/web/board", "packages/domain/src"],
    });

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    tracker = new InMemoryWorkTracker(() => NOW);
    leases = new FileLeases(new InMemoryFileLeaseStore(), () => NOW);
    projectId = (await tracker.createProject({ name: "AI", key: "AI", repos: [] })).id;
    ticket = await tracker.createTicket(projectId, { title: "Red PR" }, "andy");
  });

  it("GivenASpentFreshBuildAndALease_WhenFlaggedFixCap_ThenTheLeaseIsReleasedAndTheTicketSaysWhichPaths", async () => {
    await takeLease();
    await spendFreshBuild();
    await flagFixCap(tracker, ticket, words, { onCapFlagged: null, leases });

    expect(await leases.held(projectId)).toEqual([]);
    const [comment, ...more] = await releaseComments();
    expect(more).toEqual([]);
    expect(comment).toMatchObject({ actor: "system" });
    expect(comment?.body).toContain("`apps/web/board`, `packages/domain/src`");
    const now = await tracker.getTicket(projectId, ticket.id);
    expect(now?.needsYouReason).toMatchObject({ cause: "fix_cap" });
  });

  it("GivenAnUnusedFreshBuild_WhenFlaggedFixCap_ThenTheLeaseIsKept", async () => {
    await takeLease();
    const onFlagged = vi.fn(async () => undefined);
    await flagFixCap(tracker, ticket, words, { onCapFlagged: onFlagged, leases });

    expect((await leases.held(projectId)).map((l) => l.ticketId)).toEqual([ticket.id]);
    expect(await releaseComments()).toEqual([]);
    expect(onFlagged).toHaveBeenCalledOnce();
  });

  it("GivenNoLease_WhenFlaggedFixCapWithTheFreshBuildSpent_ThenNoReleaseComment", async () => {
    await spendFreshBuild();
    await flagFixCap(tracker, ticket, words, { onCapFlagged: null, leases });

    expect(await releaseComments()).toEqual([]);
    const now = await tracker.getTicket(projectId, ticket.id);
    expect(now?.needsYouReason).toMatchObject({ cause: "fix_cap" });
  });

  it("GivenTheReleaseWriteFails_WhenFlaggedFixCapWithTheFreshBuildSpent_ThenItIsLoggedAndTheFlagStands", async () => {
    await takeLease();
    await spendFreshBuild();
    const failing = {
      drop: vi.fn(async () => Promise.reject(new Error("store down"))),
      held: (id: string) => leases.held(id),
    };
    await flagFixCap(tracker, ticket, words, { onCapFlagged: null, leases: failing });

    expect(failing.drop).toHaveBeenCalledWith(projectId, ticket.id);
    expect(await releaseComments()).toEqual([]);
    // The lease stays until it expires (FILE_LEASE_MAX_AGE_MS).
    expect((await leases.held(projectId)).map((l) => l.ticketId)).toEqual([ticket.id]);
    const now = await tracker.getTicket(projectId, ticket.id);
    expect(now?.needsYouReason).toMatchObject({ cause: "fix_cap" });
    expect(console.log).toHaveBeenCalledWith(
      expect.stringContaining("file lease release after fix cap failed"),
    );
  });
});
