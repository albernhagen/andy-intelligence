import { afterEach, describe, expect, it, vi } from "vitest";
import { warnIfCapped } from "./read-cap";

describe("warnIfCapped (AI-1079)", () => {
  afterEach(() => vi.restoreAllMocks());

  it("GivenAReadBelowItsCap_WhenChecked_ThenNothingIsLogged", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    warnIfCapped("work-tracker", "listTickets", 4_999, 5_000, { projectId: "ai" });
    expect(log).not.toHaveBeenCalled();
  });

  it("GivenAReadOfExactlyItsCap_WhenChecked_ThenAWarningSaysTheListMayBeIncomplete", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    warnIfCapped("work-tracker", "listTickets", 5_000, 5_000, { projectId: "ai" });
    expect(log).toHaveBeenCalledOnce();
    expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toEqual({
      severity: "WARNING",
      message: "a list read reached its read cap; the list may be incomplete",
      component: "work-tracker",
      read: "listTickets",
      cap: 5_000,
      projectId: "ai",
    });
  });
});
