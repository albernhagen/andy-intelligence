import { describe, expect, it } from "vitest";
import type { IdeaReview } from "../entities/idea-review";
import { InMemoryIdeaReviewStore } from "./idea-reviews";

const review = (projectId: string, summary: string): IdeaReview => ({
  projectId,
  at: "2026-12-27T10:00:00.000Z",
  by: "owner",
  status: "done",
  failure: null,
  summary,
  recommendations: [{ ticketId: "t1", key: "AI-1", move: "drop", reason: "Shipped." }],
  ideaCount: 1,
  leftOut: 0,
  fingerprint: "abc",
  runId: "run-1",
});

describe("InMemoryIdeaReviewStore", () => {
  it("is null before the first review", async () => {
    expect(await new InMemoryIdeaReviewStore().get("ai")).toBeNull();
  });

  it("keeps one review per project, the latest", async () => {
    const store = new InMemoryIdeaReviewStore();
    await store.put(review("ai", "first"));
    await store.put(review("ai", "second"));
    await store.put(review("medi", "other"));
    expect((await store.get("ai"))?.summary).toBe("second");
    expect((await store.get("medi"))?.summary).toBe("other");
  });

  it("returns copies, so a caller's edit doesn't reach the store", async () => {
    const store = new InMemoryIdeaReviewStore();
    await store.put(review("ai", "first"));
    const got = await store.get("ai");
    got!.summary = "changed";
    expect((await store.get("ai"))?.summary).toBe("first");
  });

  it("refuses a review that doesn't fit the schema", async () => {
    const bad = { ...review("ai", "x"), status: "maybe" } as unknown as IdeaReview;
    await expect(new InMemoryIdeaReviewStore().put(bad)).rejects.toThrow();
  });
});
