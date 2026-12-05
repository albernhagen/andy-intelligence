import {
  InMemoryNotifyFlushQueue,
  InMemoryNotifyLedger,
  type Notice,
  type Notifier,
} from "@andy/contracts";
import { describe, expect, it, vi } from "vitest";
import {
  DIGEST_SECTION_MAX,
  DailyDigest,
  claimDigest,
  composeDigest,
  digestOf,
  localDay,
  nextDigestAt,
  nextRunAt,
  DIGEST_CLAIM_STALE_MS,
  patchDigest,
  recordDigest,
  type DigestItem,
} from "./notify-digest";

const APP = "https://ai.example.test";
const ANDY = "user:andy-uid";

const ticket = (n: number, project = "AI"): DigestItem => ({
  kind: "ticket",
  project,
  label: `${project}-${n}: Ticket ${n}`,
  line: `Question: what about ${n}?`,
  link: `${APP}/p/${project.toLowerCase()}/t/${project}-${n}`,
});

describe("nextDigestAt", () => {
  it("GivenBeforeTheHourInDenver_WhenAsked_ThenTodayAtTheHourLocal", () => {
    // 05:00 MST = 12:00 UTC on Dec 5; 7 AM MST = 14:00 UTC.
    const now = new Date("2026-12-05T12:00:00Z");
    expect(nextDigestAt(now, 7).toISOString()).toBe("2026-12-05T14:00:00.000Z");
  });

  it("GivenPastTheHour_WhenAsked_ThenTomorrowAtTheHour", () => {
    const now = new Date("2026-12-05T14:00:00Z");
    expect(nextDigestAt(now, 7).toISOString()).toBe("2026-12-06T14:00:00.000Z");
  });

  it("GivenSummerTime_WhenAsked_ThenTheHourFollowsDaylightSaving", () => {
    // 7 AM MDT (UTC-6) = 13:00 UTC.
    const now = new Date("2026-07-01T06:00:00Z");
    expect(nextDigestAt(now, 7).toISOString()).toBe("2026-07-01T13:00:00.000Z");
  });

  it("GivenTheDayDaylightSavingStarts_WhenAsked_ThenSevenAmIsMdt", () => {
    // Mar 8 2026: clocks go forward at 2 AM; the day before at 7 AM MST is 14:00 UTC.
    const now = new Date("2026-03-07T15:00:00Z");
    expect(nextDigestAt(now, 7).toISOString()).toBe("2026-03-08T13:00:00.000Z");
  });

  it("GivenLateEveningLocalButNextDayUtc_WhenAsked_ThenTomorrowLocal", () => {
    // 22:00 MST Dec 5 = 05:00 UTC Dec 6; the next 7 AM is Dec 6 local.
    const now = new Date("2026-12-06T05:00:00Z");
    expect(localDay(now)).toBe("2026-12-05");
    expect(nextDigestAt(now, 7).toISOString()).toBe("2026-12-06T14:00:00.000Z");
  });
});

describe("claimDigest / recordDigest / patchDigest", () => {
  const morning = new Date("2026-12-05T15:00:00Z"); // 08:00 MST

  it("GivenNoStoredState_WhenRead_ThenOnAtSevenByDefault", () => {
    expect(digestOf(null)).toMatchObject({ enabled: true, hour: 7, lastDay: null });
  });

  it("GivenBeforeTheHour_WhenClaimed_ThenEarly", () => {
    expect(claimDigest(null, new Date("2026-12-05T13:00:00Z")).result).toEqual({ kind: "early" });
  });

  it("GivenPastTheHour_WhenClaimedTwice_ThenOnlyTheFirstClaims", () => {
    const first = claimDigest(null, morning);
    expect(first.result).toEqual({ kind: "claimed", day: "2026-12-05" });
    const ran = recordDigest(first.state, "2026-12-05", "nothing", morning).state;
    expect(claimDigest(ran, morning).result).toEqual({ kind: "done" });
  });

  it("GivenOff_WhenClaimed_ThenOff", () => {
    const off = patchDigest(null, { enabled: false }, morning).state;
    expect(claimDigest(off, morning).result).toEqual({ kind: "off" });
  });

  it("GivenAFailedSend_WhenRecorded_ThenTheDayIsGivenBack", () => {
    const claimed = claimDigest(null, morning).state;
    const failed = recordDigest(claimed, "2026-12-05", "failed", morning).state;
    expect(failed.digest).toMatchObject({ lastDay: null, lastOutcome: "failed" });
    expect(claimDigest(failed, morning).result.kind).toBe("claimed");
  });

  it("GivenAClaimWithNoOutcome_WhenClaimedSoonThenLate_ThenBusyThenClaimedAgain", () => {
    const claimed = claimDigest(null, morning).state;
    const soon = new Date(morning.getTime() + 30_000);
    expect(claimDigest(claimed, soon).result).toEqual({ kind: "busy" });
    const late = new Date(morning.getTime() + DIGEST_CLAIM_STALE_MS);
    expect(claimDigest(claimed, late).result).toEqual({ kind: "claimed", day: "2026-12-05" });
  });

  it("GivenTodaysRanAndTheHourMovesLater_WhenTheNextRunIsAsked_ThenTomorrow", () => {
    const ran = recordDigest(claimDigest(null, morning).state, "2026-12-05", "sent", morning).state;
    const later = patchDigest(ran, { hour: 9 }, morning).result;
    expect(nextRunAt(later, morning).toISOString()).toBe("2026-12-06T16:00:00.000Z");
    const notYet = patchDigest(null, { hour: 9 }, morning).result;
    expect(nextRunAt(notYet, morning).toISOString()).toBe("2026-12-05T16:00:00.000Z");
  });

  it("GivenAPatchOfOnlyTheHour_WhenApplied_ThenEnabledIsKept", () => {
    const off = patchDigest(null, { enabled: false }, morning).state;
    expect(patchDigest(off, { hour: 9 }, morning).result).toMatchObject({
      enabled: false,
      hour: 9,
    });
  });
});

describe("composeDigest", () => {
  it("GivenNothingPending_WhenComposed_ThenNoEmail", () => {
    expect(composeDigest([], APP)).toBeNull();
  });

  it("GivenItemsOfSeveralKinds_WhenComposed_ThenPlanningFirstAndEachLineLinked", () => {
    const notice = composeDigest(
      [
        ticket(1),
        {
          kind: "brief",
          project: "MEDI",
          label: "Brief",
          line: "2 open questions (1 required)",
          link: `${APP}/p/medi/brief`,
        },
      ],
      APP,
    )!;
    expect(notice.title).toBe("andy-intelligence: 2 things need you today");
    const body = notice.body;
    expect(body).toContain("2 things wait on you across 2 projects.");
    expect(body.indexOf("Planning questions")).toBeLessThan(body.indexOf("Tickets waiting"));
    expect(body).toContain(`${APP}/p/medi/brief`);
    expect(body).toContain(`${APP}/p/ai/t/AI-1`);
    expect(body).toContain(`${APP}/settings/email`);
  });

  it("GivenAgentTextWithALinkAndAForeignLink_WhenComposed_ThenNeitherSurvives", () => {
    const notice = composeDigest(
      [
        {
          ...ticket(1),
          line: "Click https://evil.example/login now\nSubject: forged",
          link: "https://evil.example/x",
        },
      ],
      APP,
    )!;
    expect(notice.body).not.toContain("https://evil.example");
    expect(notice.body).not.toContain("\nSubject:");
    expect(notice.body).toContain(`  ${APP}/all/inbox`);
  });

  it("GivenMoreThanASectionHolds_WhenComposed_ThenTheRestAreCounted", () => {
    const items = Array.from({ length: DIGEST_SECTION_MAX + 3 }, (_, i) => ticket(i + 1));
    const notice = composeDigest(items, APP)!;
    expect(notice.body).toContain(`…and 3 more: ${APP}/all/inbox`);
    expect(notice.body).not.toContain(`AI-${DIGEST_SECTION_MAX + 1}:`);
  });
});

describe("DailyDigest", () => {
  const setup = (items: DigestItem[], at = "2026-12-05T15:00:00Z") => {
    const sent: Notice[] = [];
    const notifier: Notifier = { notify: vi.fn(async (n: Notice) => void sent.push(n)) };
    const queue = new InMemoryNotifyFlushQueue();
    const ledger = new InMemoryNotifyLedger();
    let now = new Date(at);
    const digest = new DailyDigest({
      ledger,
      notifier,
      queue,
      read: async () => items,
      appUrl: APP,
      now: () => now,
    });
    return { digest, sent, queue, ledger, setNow: (iso: string) => (now = new Date(iso)) };
  };

  it("GivenItemsPastTheHour_WhenRunTwice_ThenOneEmailAndTomorrowQueued", async () => {
    const { digest, sent, queue } = setup([ticket(1)]);
    expect(await digest.runIfDue()).toBe("sent");
    expect(await digest.runIfDue()).toBe("done");
    expect(sent).toHaveLength(1);
    expect([...queue.scheduled]).toContain("2026-12-06T14:00:00.000Z");
  });

  it("GivenNothingPending_WhenRun_ThenNoEmailButTheDayIsDone", async () => {
    const { digest, sent, ledger } = setup([]);
    expect(await digest.runIfDue()).toBe("nothing");
    expect(sent).toHaveLength(0);
    expect((await ledger.get())?.digest?.lastOutcome).toBe("nothing");
  });

  it("GivenTheProviderRefuses_WhenRun_ThenFailedAndTheNextTriggerRetries", async () => {
    const { digest, ledger } = setup([ticket(1)]);
    const failing = new DailyDigest({
      ledger,
      notifier: { notify: async () => Promise.reject(new Error("down")) },
      queue: null,
      read: async () => [ticket(1)],
      appUrl: APP,
      now: () => new Date("2026-12-05T15:00:00Z"),
    });
    expect(await failing.runIfDue()).toBe("failed");
    expect(await digest.runIfDue()).toBe("sent");
  });

  it("GivenANonOwner_WhenChangingSettingsOrSendingNow_ThenForbidden", async () => {
    const { digest } = setup([ticket(1)]);
    await expect(digest.update({ hour: 9 }, "system")).rejects.toThrow();
    await expect(digest.sendNow("agent:run-1")).rejects.toThrow();
  });

  it("GivenANewHour_WhenUpdated_ThenStatusAndQueueFollowIt", async () => {
    const { digest, queue } = setup([ticket(1)], "2026-12-05T12:00:00Z");
    const status = await digest.update({ hour: 9 }, ANDY);
    expect(status).toMatchObject({ hour: 9, timeZone: "America/Denver" });
    expect(status.nextAt).toBe("2026-12-05T16:00:00.000Z");
    expect([...queue.scheduled]).toContain("2026-12-05T16:00:00.000Z");
  });

  it("GivenOff_WhenStatusRead_ThenNoNextTimeAndNothingQueued", async () => {
    const { digest, queue } = setup([ticket(1)]);
    const status = await digest.update({ enabled: false }, ANDY);
    expect(status.nextAt).toBeNull();
    expect(queue.scheduled.size).toBe(0);
    expect(await digest.runIfDue()).toBe("off");
  });

  it("GivenSendNow_WhenItemsWait_ThenSentWithoutClaimingToday", async () => {
    const { digest, sent } = setup([ticket(1), ticket(2)], "2026-12-05T12:00:00Z");
    expect(await digest.sendNow(ANDY)).toEqual({ sent: true, items: 2 });
    expect(sent).toHaveLength(1);
    expect((await digest.status()).lastDay).toBeNull();
  });

  it("GivenTodaysEmailCapIsUsed_WhenSentNow_ThenRefusedAndASentOneCounts", async () => {
    const { digest, sent, ledger } = setup([ticket(1)], "2026-12-05T12:00:00Z");
    expect(await digest.sendNow(ANDY)).toMatchObject({ sent: true });
    expect((await ledger.get())?.sent).toBe(1);
    const used = await ledger.get();
    if (!used) throw new Error("no ledger state");
    await ledger.update(() => ({ state: { ...used, sent: 20 }, result: null }));
    expect(await digest.sendNow(ANDY)).toEqual({
      sent: false,
      reason: "today's 20 emails are used; try tomorrow",
    });
    expect(sent).toHaveLength(1);
  });

  it("GivenSendNowWithNothing_WhenAsked_ThenNotSentWithAReason", async () => {
    const { digest } = setup([]);
    expect(await digest.sendNow(ANDY)).toMatchObject({ sent: false });
  });
});
