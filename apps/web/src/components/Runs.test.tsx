import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ApiContext, createApi } from "@/lib/api";
import { StartRuns } from "./Runs";

/** AI-1245: an open PR turns off "Start build task" only, and says why. */

const api = createApi({
  baseUrl: "http://localhost",
  getToken: async () => "t",
  fetch: async () => new Response("{}"),
});

const path = { projectId: "p1", ticketId: "t1" };

const btn = (name: string) => screen.getByRole<HTMLButtonElement>("button", { name });

function renderStart(openPr: number | null) {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ApiContext.Provider value={api}>
        <StartRuns path={path} runs={[]} openPr={openPr} />
      </ApiContext.Provider>
    </QueryClientProvider>,
  );
}

describe("StartRuns", () => {
  it("GivenAnOpenPR_WhenRendered_ThenOnlyBuildIsDisabledWithTheReason", () => {
    renderStart(72);
    expect(btn("Start build task").disabled).toBe(true);
    expect(btn("Start refine task").disabled).toBe(false);
    expect(screen.getByText(/PR #72 is open/)).toBeTruthy();
  });

  it("GivenNoOpenPR_WhenRendered_ThenBothEnabledAndNoMessage", () => {
    renderStart(null);
    expect(btn("Start build task").disabled).toBe(false);
    expect(btn("Start refine task").disabled).toBe(false);
    expect(screen.queryByText(/is open/)).toBeNull();
  });
});
