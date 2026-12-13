import { sign } from "@octokit/webhooks-methods";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { REPO, createdApp, githubApp } from "./github/test-app";
import { WEBHOOK_PATH } from "./github/webhooks";

/**
 * AI-741 (ADR-0297): the first fill, end to end in-process with only GitHub faked. A push to the
 * project's default branch starts one read-only first-fill task when sections are empty; the
 * next push starts none. The owner's route starts it by hand.
 */

describe("first fill flow", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  async function world() {
    const t = githubApp();
    await t.connections.save({ ...createdApp, connectedAt: "2026-11-03T00:00:00Z" });
    const res = await t.call("/api/projects", {
      method: "POST",
      body: JSON.stringify({ name: "Trail", key: "TRL", repos: [REPO] }),
    });
    const project = (await res.json()) as { id: string };
    let delivery = 0;
    const pushMain = async (after: string) => {
      const payload = JSON.stringify({
        ref: "refs/heads/main",
        after,
        repository: { full_name: REPO, default_branch: "main" },
      });
      return t.app.request(WEBHOOK_PATH, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-github-event": "push",
          "x-github-delivery": `d-${++delivery}`,
          "x-hub-signature-256": await sign(createdApp.webhookSecret, payload),
        },
        body: payload,
      });
    };
    const firstFills = async () =>
      (await t.runs.listActive(project.id)).filter((r) => r.step === "first-fill");
    return { t, project, pushMain, firstFills };
  }

  it("GivenEmptySections_WhenMainMovesTwice_ThenOneFirstFillTaskStarts", async () => {
    const w = await world();
    expect((await w.pushMain("a".repeat(40))).status).toBe(200);
    const started = await w.firstFills();
    expect(started).toHaveLength(1);
    expect(started[0]).toMatchObject({ ticketId: null, tier: "strong" });
    expect(started[0]!.prompt).toContain("<empty-sections>");
    expect((await w.t.tracker.getProject(w.project.id))!.firstFill?.runId).toBe(started[0]!.id);
    await w.pushMain("b".repeat(40));
    expect(await w.firstFills()).toHaveLength(1);
  });

  it("GivenAFirstFillInFlight_WhenTheOwnerStartsAnother_ThenRefused", async () => {
    const w = await world();
    const path = `/api/projects/${w.project.id}/first-fill`;
    const first = await w.t.call(path, { method: "POST" });
    expect(first.status).toBe(201);
    const second = await w.t.call(path, { method: "POST" });
    expect(second.status).toBe(409);
    expect(await w.firstFills()).toHaveLength(1);
  });
});
