import {
  InMemoryCodeHost,
  InMemoryRunStore,
  InMemoryWorkTracker,
  type NewTicket,
  type Ticket,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { BuildDispatcher } from "./build-dispatch";
import { RunService } from "./runs";
import { WorkflowExecutor } from "./test-executor";

/**
 * AI-1131: a Ready ticket stored before the touches input guard, with prose in its touches, keeps
 * building; dispatch skips the prose when it compares touches with builds in flight.
 */

const REPO = {
  fullName: "albernhagen/andy-intelligence",
  defaultBranch: "main",
  private: false,
  url: "https://github.com/albernhagen/andy-intelligence",
};

const ready = (title: string): NewTicket => ({
  type: "feature",
  title,
  body: "Andy can't see his tickets.",
  acceptanceCriteria: ["WHEN Andy opens the board THE SYSTEM SHALL list his tickets"],
  size: "S",
  sizeReason: "one screen",
  touches: [`areas/${title}/**`],
});

describe("stored prose touches at dispatch (AI-1131)", () => {
  let tracker: InMemoryWorkTracker;
  let runStore: InMemoryRunStore;
  let dispatcher: BuildDispatcher;
  let projectId: string;
  let ms: number;
  const now = () => new Date((ms += 1000));

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    ms = Date.parse("2026-12-22T12:00:00.000Z");
    tracker = new InMemoryWorkTracker(now);
    runStore = new InMemoryRunStore(now);
    const host = new InMemoryCodeHost([REPO]);
    const runs = new RunService(
      tracker,
      runStore,
      new WorkflowExecutor(host),
      now,
      null,
      null,
      host,
    );
    dispatcher = new BuildDispatcher(tracker, runStore, runs, now);
    projectId = (await tracker.createProject({ name: "AI", key: "AI", repos: [REPO.fullName] })).id;
    await tracker.updateProject(projectId, {
      autoRefine: false,
      autoBuild: true,
      buildEnabled: true,
    });
  });

  /** A Ready ticket whose stored touches are set past the input guard, as an older ticket's are. */
  const readyWithStoredTouches = async (title: string, touches: string[]) => {
    const t = await tracker.createTicket(projectId, ready(title), "andy");
    await tracker.updateTicket(
      projectId,
      t.id,
      { stage: { to: "ready", forced: false, reason: null } },
      "andy",
    );
    (tracker as unknown as { tickets: Map<string, Ticket> }).tickets.get(t.id)!.touches = touches;
    return t;
  };
  const builds = (ticketId: string) => runStore.listForTicket(projectId, ticketId, "build");

  it("GivenStoredProseEntries_WhenNext_ThenTheyStillBuild", async () => {
    const prose = await readyWithStoredTouches("Prose", ["areas/Prose/**", "the weekly review"]);
    const noted = await readyWithStoredTouches("Noted", ["apps/api/** (weekly review hooks)"]);
    await dispatcher.next(projectId);
    await dispatcher.next(projectId);
    expect(await builds(prose.id)).toHaveLength(1);
    expect(await builds(noted.id)).toHaveLength(1);
  });

  it("GivenABuildWithPathsAndProse_WhenNext_ThenAReadyTicketOnItsPathWaitsAndOneElsewhereStarts", async () => {
    const first = await readyWithStoredTouches("First", ["apps/api/**/x*.ts", "the weekly review"]);
    await dispatcher.next(projectId);
    expect(await builds(first.id)).toHaveLength(1);
    const same = await readyWithStoredTouches("Same", ["apps/api/src/x.ts"]);
    const elsewhere = await readyWithStoredTouches("Elsewhere", ["apps/web/**/*.ts"]);
    await dispatcher.next(projectId);
    await dispatcher.next(projectId);
    expect(await builds(same.id)).toEqual([]);
    expect(await builds(elsewhere.id)).toHaveLength(1);
  });
});
