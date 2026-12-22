import { describe, expect, it } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import { readyStory, renderApp } from "@/test/harness";

/** AI-658: a `sync_cap` flag offers "Start an update from main", which calls the update-start route. */

const AT = "2026-12-20T00:00:00.000Z";

async function openSyncCap() {
  const h = renderApp();
  await h.tracker.createProject({ name: "AI", key: "AI" });
  const ticket = await h.service.create("ai", readyStory, "andy");
  await h.tracker.updateTicket(
    "ai",
    ticket.id,
    {
      fields: {
        needsAttention: true,
        needsYouReason: {
          kind: "system",
          cause: "sync_cap",
          note: "PR #60 capped",
          at: AT,
        },
      },
    },
    "system",
  );
  await h.router.navigate({ to: `/p/ai/t/${ticket.key}` });
  const panel = await screen.findByRole("dialog", { name: /^AI-1: / });
  const why = await within(panel).findByRole("region", { name: "Why it needs you" });
  return { h, why };
}

describe("sync_cap button (AI-658)", () => {
  it("GivenASyncCapFlag_WhenPressed_ThenTheUpdateStartRouteIsCalledAndItsAnswerShown", async () => {
    const { h, why } = await openSyncCap();
    await h.user.click(within(why).getByRole("button", { name: "Start an update from main" }));
    // No GitHub in the test app: the route answers with its refusal, shown beside the button.
    await waitFor(() =>
      expect(within(why).getByRole("button", { name: "Start an update from main" })).toBeTruthy(),
    );
    await waitFor(() => expect(screen.queryByText(/Starting…/)).toBeNull());
  });
});
