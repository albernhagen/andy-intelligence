import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import type { EpicCardWait, Ticket } from "@andy/contracts";
import { Markers } from "@/components/board/BoardCard";
import { epicWaitMarker } from "@/lib/board";

/** AI-861: an epic's ticket cards say what they wait on and their merge queue place. */

const ticket = {
  id: "t1",
  key: "AI-5",
  size: null,
  risk: null,
  confidence: null,
  createdAt: "2020-01-01T00:00:00.000Z",
  stage: "ready",
  dorStatus: "met",
  upNextRank: null,
  archived: false,
  touches: [],
  overrides: {},
} as unknown as Ticket;

function card(epicWait: EpicCardWait, stage: Ticket["stage"] = "ready", blockers = [] as string[]) {
  render(
    <Markers
      ticket={{ ...ticket, stage }}
      openQuestions={0}
      needsAttention={false}
      run={null}
      pullRequest={null}
      epicWait={epicWait}
      blockers={blockers.map((key) => ({ key }))}
      archived={false}
      sentBack={null}
      worker="agent"
      stage={stage}
      type="feature"
    />,
  );
}

const wait = (w: EpicCardWait["wait"], queue: EpicCardWait["queue"] = null): EpicCardWait => ({
  ticketKey: "AI-5",
  wait: w,
  queue,
});

describe("epic wait markers on board cards (AI-861)", () => {
  it("GivenATicketWaitingOnABlocker_WhenItsCardShows_ThenTheCardNamesTheBlockingTicket", () => {
    card(wait({ reason: "blocker", by: "AI-3" }));
    expect(screen.getByText("Blocked by AI-3")).toBeTruthy();
  });

  it("GivenTheBlockerIsAlreadyNamed_WhenItsCardShows_ThenItIsNamedOnce", () => {
    card(wait({ reason: "blocker", by: "AI-3" }), "ready", ["AI-3"]);
    expect(screen.getAllByText("Blocked by AI-3")).toHaveLength(1);
  });

  it("GivenAWaitWithNoReason_WhenItsCardShows_ThenTheCardSaysUnknown", () => {
    card(wait({ reason: null, by: null }));
    expect(screen.getByText("Waiting · unknown")).toBeTruthy();
  });

  it("GivenAReasonThisVersionDoesNotKnow_ThenTheMarkerSaysUnknown", () => {
    const odd = { reason: "later", by: "AI-1" } as unknown as EpicCardWait["wait"];
    expect(epicWaitMarker(odd, [])?.text).toBe("Waiting · unknown");
  });

  it("GivenAFileLease_WhenItsCardShows_ThenTheCardNamesTheTicketHoldingIt", () => {
    card(wait({ reason: "lease", by: "AI-2" }));
    expect(screen.getByText("Files held by AI-2")).toBeTruthy();
  });

  it("GivenItsEpicAtItsLimit_WhenItsCardShows_ThenTheHoverNamesTheBuildingTicket", () => {
    card(wait({ reason: "cap", by: "AI-4" }));
    expect(screen.getByText("Epic at its limit").getAttribute("title")).toContain("AI-4");
  });

  it("GivenAPrQueuedToMerge_WhenItsCardShows_ThenTheCardShowsItsPosition", () => {
    card(wait(null, { position: 2, of: 3 }), "ready_for_review");
    expect(screen.getByText("Merge queue 2 of 3")).toBeTruthy();
  });

  it("GivenACardThatLeftReady_WhenAnOldWaitArrives_ThenNoWaitShows", () => {
    card(wait({ reason: "lease", by: "AI-2" }), "in_progress");
    expect(screen.queryByText("Files held by AI-2")).toBeNull();
  });
});
