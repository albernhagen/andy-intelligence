import { describe, expect, it } from "vitest";
import { screen, within } from "@testing-library/react";
import { readyStory, renderApp } from "@/test/harness";

/** AI-658: a `sync_cap` flag offers "Start an update from main", which calls the update-start route. */

const AT = "2026-12-20T00:00:00.000Z";

async function openSyncCap() {
  const posts: string[] = [];
  const h = renderApp("/", {
    beforeFetch: async (request) => {
      if (request.method === "POST") posts.push(new URL(request.url).pathname);
    },
  });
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
  return { h, why, posts, ticket };
}

describe("sync_cap button (AI-658)", () => {
  it("GivenASyncCapFlag_WhenPressed_ThenTheUpdateStartRouteIsCalledAndItsAnswerShown", async () => {
    const { h, why, posts, ticket } = await openSyncCap();
    await h.user.click(within(why).getByRole("button", { name: "Start an update from main" }));
    // No GitHub in the test app: the route answers with its refusal, shown in the box.
    expect(await within(why).findByText(/nowhere to run it: connect GitHub first/)).toBeTruthy();
    expect(posts).toEqual([`/api/projects/ai/tickets/${ticket.id}/update-start`]);
  });
});
