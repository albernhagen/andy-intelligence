import { describe, expect, it } from "vitest";
import type { WatchdogQueue } from "../ports";

/** @public Used by @andy/store through `exports.gen.ts`, which knip doesn't follow. */
export function watchdogQueueContract(name: string, make: () => Promise<WatchdogQueue>): void {
  describe(`WatchdogQueue contract: ${name}`, () => {
    const runId = () => `run-${crypto.randomUUID()}`;
    const at = "2026-11-04T13:00:00.000Z";

    it("GivenANewRun_WhenScheduled_ThenScheduled", async () => {
      expect(await (await make()).schedule({ runId: runId(), at })).toBe("scheduled");
    });

    it("GivenAScheduledRun_WhenScheduledAgain_ThenDuplicate", async () => {
      const queue = await make();
      const id = runId();
      await queue.schedule({ runId: id, at });
      expect(await queue.schedule({ runId: id, at: "2026-11-04T14:00:00.000Z" })).toBe("duplicate");
    });

    it("GivenAnInvalidRunId_WhenScheduled_ThenRejected", async () => {
      await expect((await make()).schedule({ runId: "a/b", at })).rejects.toThrow();
    });

    it("GivenAVerifyingCheck_WhenScheduledTwiceForOneTime_ThenDuplicate_AndANewTimeSchedules", async () => {
      const queue = await make();
      const ticketId = runId();
      const check = { kind: "verifying" as const, projectId: "ai", ticketId, at };
      expect(await queue.scheduleCheck(check)).toBe("scheduled");
      expect(await queue.scheduleCheck(check)).toBe("duplicate");
      expect(await queue.scheduleCheck({ ...check, at: "2026-11-04T15:00:00.000Z" })).toBe(
        "scheduled",
      );
    });

    it("GivenAnInvalidSubject_WhenACheckIsScheduled_ThenRejected", async () => {
      await expect(
        (await make()).scheduleCheck({ kind: "autopilot_retry", projectId: "a/b", at }),
      ).rejects.toThrow();
      await expect(
        (await make()).scheduleCheck({
          kind: "verifying",
          projectId: "ai",
          ticketId: "a/b",
          at,
        }),
      ).rejects.toThrow();
    });
  });
}
