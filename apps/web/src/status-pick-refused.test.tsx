import { describe, expect, it } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import { StatusPick } from "@/components/roadmap/RoadmapParts";
import { renderApp } from "@/test/harness";

/**
 * A milestone's status pick (AI-378) when every save is refused: each refusal shows as a new
 * alert, even when its words match the last one, so a second click never looks like nothing
 * happened (the silent-button check, AI-449, caught "Approved" after a refused "Not reviewed").
 */

describe("status pick refused twice", () => {
  it("GivenARefusedSave_WhenAnotherOptionIsRefusedTheSameWay_ThenANewAlertReplacesTheOld", async () => {
    const harness = renderApp("/", {
      beforeFetch: async (request) => {
        if (request.method === "PATCH") throw new Error("Refused");
      },
      ui: (
        <StatusPick
          projectId="ai"
          milestone={{ id: "m2", name: "M2: Backups", status: "parked" }}
        />
      ),
    });
    const group = screen.getByRole("group", { name: "Status of M2: Backups" });

    await harness.user.click(within(group).getByRole("button", { name: "Not reviewed" }));
    const first = await screen.findByRole("alert");
    await harness.user.click(within(group).getByRole("button", { name: "Approved" }));

    await waitFor(() => {
      const now = screen.getByRole("alert");
      expect(now).not.toBe(first);
      expect(now.textContent).toBe(first.textContent);
    });
  });
});
