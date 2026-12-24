import { describe, expect, it } from "vitest";
import { CodeHostEvent } from "../entities";
import type { CodeEventLog } from "../ports";

/**
 * CodeEventLog suite. Every test uses fresh delivery IDs, so it can share a store.
 * @public Used by @andy/store through `exports.gen.ts`, which knip doesn't follow.
 */
export function codeEventLogContract(name: string, make: () => Promise<CodeEventLog>): void {
  describe(`CodeEventLog contract: ${name}`, () => {
    const event = (deliveryId: string, title = "Add thing"): CodeHostEvent => ({
      kind: "pull_request",
      deliveryId,
      projectId: "ai",
      repo: "owner/repo",
      action: "opened",
      receivedAt: "2026-11-02T12:00:00.000Z",
      pullRequest: {
        number: 7,
        state: "open",
        draft: false,
        title,
        bodyFirstLine: "AI-7",
        fromFork: false,
        intoDefaultBranch: true,
        headRef: "m1.5/github-app",
        headSha: "abc123",
        baseRef: "main",
        url: "https://github.com/owner/repo/pull/7",
      },
    });

    it("GivenANewDelivery_WhenRecorded_ThenItIsStoredUnchanged", async () => {
      const log = await make();
      const id = crypto.randomUUID();
      expect(await log.record(event(id))).toBe("recorded");
      const read = await log.get(id);
      expect(read).toEqual(event(id));
      expect(CodeHostEvent.parse(read)).toEqual(read);
    });

    it("GivenARecordedDelivery_WhenReplayed_ThenItIsANoOpAndTheFirstRecordStays", async () => {
      const log = await make();
      const id = crypto.randomUUID();
      await log.record(event(id));
      expect(await log.record(event(id, "Changed on replay"))).toBe("duplicate");
      expect(await log.get(id)).toEqual(event(id));
    });

    it("GivenConcurrentDeliveriesWithOneId_WhenRecorded_ThenExactlyOneIsRecorded", async () => {
      const log = await make();
      const id = crypto.randomUUID();
      const results = await Promise.all([1, 2, 3].map(() => log.record(event(id))));
      expect(results.filter((r) => r === "recorded")).toHaveLength(1);
    });

    it("GivenEachEventKind_WhenRecorded_ThenItRoundTrips", async () => {
      const log = await make();
      const base = {
        projectId: "ai",
        repo: "owner/repo",
        action: "completed",
        receivedAt: "2026-11-02T12:00:00.000Z",
      };
      const check: CodeHostEvent = {
        ...base,
        kind: "check_run",
        deliveryId: crypto.randomUUID(),
        checkRun: {
          id: "1",
          name: "check",
          status: "completed",
          conclusion: "success",
          headSha: "abc123",
          url: "https://github.com/owner/repo/runs/1",
          pullRequestNumbers: [7],
        },
      };
      const workflow: CodeHostEvent = {
        ...base,
        kind: "workflow_run",
        deliveryId: crypto.randomUUID(),
        workflowRun: {
          id: "2",
          name: "CI",
          trigger: "pull_request",
          status: "completed",
          conclusion: null,
          headBranch: null,
          headSha: "abc123",
          url: "https://github.com/owner/repo/actions/runs/2",
        },
      };
      for (const e of [check, workflow]) {
        await log.record(e);
        expect(await log.get(e.deliveryId)).toEqual(e);
      }
    });

    it("GivenAnUnknownDelivery_WhenRead_ThenNull", async () => {
      const log = await make();
      expect(await log.get(crypto.randomUUID())).toBeNull();
    });
  });
}
