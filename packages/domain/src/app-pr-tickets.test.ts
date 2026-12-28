import { InMemoryWorkTracker, type Project, type ProposedPullRequest } from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AppPrTickets, appPrTicket, type AppProposal } from "./app-pr-tickets";
import { TicketService } from "./tickets";
import { isOwnerTicketFor } from "./pr-owner-tickets";

const REPO = "albernhagen/andy-intelligence";
const NOW = new Date("2026-12-28T12:00:00.000Z");
const proposal: AppProposal = {
  title: "Platform files update v1.2 (abcdef1)",
  branch: "baseline/update-abcdef1",
  body: "What changed: The Andy Intelligence App proposes: Platform files update.",
};
const opened = (n: number): ProposedPullRequest => ({
  number: n,
  url: `https://github.com/${REPO}/pull/${n}`,
  branch: proposal.branch,
});

describe("AppPrTickets (AI-1310)", () => {
  let tracker: InMemoryWorkTracker;
  let service: TicketService | null;
  let project: Project;
  let tickets: AppPrTickets;
  const all = async () => tracker.listTickets(project.id);

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    tracker = new InMemoryWorkTracker(() => NOW);
    project = await tracker.createProject({ name: "AI", key: "AI", repos: [REPO] });
    service = new TicketService(
      tracker,
      null,
      async () => {},
      () => NOW,
    );
    tickets = new AppPrTickets(tracker, () => service);
  });

  it("GivenAnAppPr_WhenOpened_ThenItsTicketKeyStartsTheTitleAndTheTicketOwnsThePr", async () => {
    const open = vi.fn(async (_p: AppProposal) => opened(41));
    expect(await tickets.open(REPO, proposal, open)).toEqual(opened(41));
    const [ticket] = await all();
    expect(open).toHaveBeenCalledWith({ ...proposal, title: `${ticket!.key}: ${proposal.title}` });
    expect(ticket).toMatchObject({
      title: `App PR: ${proposal.title}`,
      type: "chore",
      stage: "ready_for_review",
    });
    expect(isOwnerTicketFor(ticket!, REPO, 41)).toBe(true);
    expect(isOwnerTicketFor(ticket!, REPO, 4)).toBe(false);
    const events = await tracker.listEvents(project.id, ticket!.id);
    expect(events.some((e) => e.kind === "pr_linked")).toBe(true);
  });

  it("GivenATitleWithAKeyOrARepoInNoProject_WhenOpened_ThenOpenedAsGivenWithNoTicket", async () => {
    const open = vi.fn(async (_p: AppProposal) => opened(42));
    await tickets.open(REPO, { ...proposal, title: "AI-7: Already keyed" }, open);
    await tickets.open("someone/else", proposal, open);
    expect(open.mock.calls.map(([p]) => p.title)).toEqual(["AI-7: Already keyed", proposal.title]);
    expect(await all()).toEqual([]);
  });

  it("GivenABranchOrFirstLineNamingATicket_WhenOpened_ThenThatKeyAndNoNewTicket", async () => {
    const open = vi.fn(async (_p: AppProposal) => opened(43));
    await tickets.open(REPO, { ...proposal, branch: "agent/AI-12/run" }, open);
    await tickets.open(REPO, { ...proposal, body: "AI-13: the epic\n\nmore" }, open);
    expect(open.mock.calls.map(([p]) => p.title)).toEqual([
      `AI-12: ${proposal.title}`,
      `AI-13: ${proposal.title}`,
    ]);
    expect(await all()).toEqual([]);
  });

  it("GivenNoTicketCanBeFiled_WhenOpened_ThenNoPrOpensAndItSaysWhy", async () => {
    service = null;
    const open = vi.fn(async (_p: AppProposal) => opened(44));
    await expect(tickets.open(REPO, proposal, open)).rejects.toThrow(
      "couldn't file the ticket its PR needs",
    );
    expect(open).not.toHaveBeenCalled();
  });

  it("GivenThePrDoesNotOpen_WhenOpened_ThenItsTicketIsCancelled", async () => {
    expect(await tickets.open(REPO, proposal, async () => null)).toBeNull();
    const error = new Error("422 branch exists");
    await expect(
      tickets.open(REPO, proposal, async () => {
        throw error;
      }),
    ).rejects.toBe(error);
    expect((await all()).map((t) => t.stage)).toEqual(["cancelled", "cancelled"]);
  });

  it("GivenTheLinkFails_WhenOpened_ThenThePrReturnsAndTheTicketStillOwnsIt", async () => {
    vi.spyOn(tracker, "linkPullRequest").mockRejectedValue(new Error("store down"));
    expect(await tickets.open(REPO, proposal, async () => opened(45))).toEqual(opened(45));
    const [ticket] = await all();
    expect(ticket!.stage).toBe("ready_for_review");
    expect(isOwnerTicketFor(ticket!, REPO, 45)).toBe(true);
  });

  it("GivenThePrLineCanNotBeWritten_WhenOpened_ThenTheTicketIsCancelledNotStranded", async () => {
    const real = tracker.updateTicket.bind(tracker);
    vi.spyOn(tracker, "updateTicket").mockImplementation(async (p, id, change, actor) => {
      if (change.stage?.to === "ready_for_review") throw new Error("store down");
      return real(p, id, change, actor);
    });
    expect(await tickets.open(REPO, proposal, async () => opened(46))).toEqual(opened(46));
    const [ticket] = await all();
    expect(ticket!.stage).toBe("cancelled");
    expect(isOwnerTicketFor(ticket!, REPO, 46)).toBe(false);
  });

  it("GivenAWeirdBranchOrLongTitle_WhenTicketed_ThenTheTicketStaysPlain", () => {
    const t = appPrTicket(REPO, { title: `MEDI-2: ${"x".repeat(300)}`, branch: "$(x)", body: "" });
    expect(t.title.startsWith("App PR: xxx")).toBe(true);
    expect(t.title.length).toBeLessThanOrEqual(130);
    expect(t.body).toContain("its own branch");
    expect(t.body).toContain(`Repo: ${REPO}`);
  });
});
