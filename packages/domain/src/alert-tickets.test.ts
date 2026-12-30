import {
  InMemoryAlertTicketLedger,
  InMemoryWorkTracker,
  type AlertIncident,
  type Project,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  ALERT_BODY_MAX,
  ALERT_FIELD_MAX,
  ALERT_TICKET_DAILY_CAP,
  AlertTickets,
  alertIdentityInUse,
  alertTicket,
  cleanAlertText,
  defaultAlertIdentity,
} from "./alert-tickets";
import { TicketService } from "./tickets";

const incident = (
  policy = "api 5xx",
  state: "open" | "closed" = "open",
  extra: Partial<AlertIncident["incident"]> = {},
): AlertIncident => ({
  incident: {
    incident_id: "0.abc",
    policy_name: policy,
    condition_name: "5xx ratio above 1%",
    state,
    started_at: 1_798_000_000,
    url: "https://console.cloud.google.com/monitoring/alerting/incidents/0.abc?project=medi-prod",
    resource: {
      type: "cloud_run_revision",
      labels: { service_name: "api", location: "us-central1" },
    },
    ...extra,
  },
});

describe("AlertTickets", () => {
  let clock: number;
  let tracker: InMemoryWorkTracker;
  let ledger: InMemoryAlertTicketLedger;
  let tickets: TicketService;
  let alerts: AlertTickets;
  let project: Project;

  beforeEach(async () => {
    clock = Date.parse("2026-12-29T10:00:00.000Z");
    const now = () => new Date(clock);
    tracker = new InMemoryWorkTracker(now);
    project = await tracker.createProject({ name: "Medi", key: "MEDI", repos: ["acme/medi"] });
    tickets = new TicketService(tracker, null, null, now);
    ledger = new InMemoryAlertTicketLedger();
    alerts = new AlertTickets({ ledger, tracker, tickets, now });
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  const all = async () => tracker.listTickets(project.id);

  it("GivenAnOpenIncident_WhenReceived_ThenOneBugTicketInUpNext", async () => {
    expect(await alerts.received(project, incident())).toBe("created");
    const [t] = await all();
    expect(t?.type).toBe("bug");
    expect(t?.title).toBe("Production alert: api 5xx");
    expect(t?.upNextRank).not.toBeNull();
    expect(t?.body).toContain("`5xx ratio above 1%`");
    expect(t?.body).toContain("2026-12-23T");
    expect(t?.body).toContain("`service_name=api`");
    expect(t?.body).toContain(
      "https://console.cloud.google.com/monitoring/alerting/incidents/0.abc",
    );
    expect((await ledger.get(project.id))?.records[0]).toMatchObject({ ticketKey: t?.key });
  });

  it("GivenAnOpenTicketForThePolicy_WhenItFiresAgain_ThenACommentAndNoNewTicket", async () => {
    await alerts.received(project, incident());
    expect(await alerts.received(project, incident())).toBe("commented");
    const list = await all();
    expect(list).toHaveLength(1);
    const events = await tracker.listEvents(project.id, list[0]!.id);
    expect(JSON.stringify(events)).toContain("The alert fired again");
  });

  it("GivenAnOpenTicket_WhenTheAlertCloses_ThenACommentAndTheStageIsUnchanged", async () => {
    await alerts.received(project, incident());
    const before = (await all())[0]!;
    expect(await alerts.received(project, incident("api 5xx", "closed"))).toBe("commented");
    const after = (await all())[0]!;
    expect(after.stage).toBe(before.stage);
    expect(after.upNextRank).toBe(before.upNextRank);
    expect(JSON.stringify(await tracker.listEvents(project.id, after.id))).toContain(
      "The alert closed",
    );
  });

  it("GivenNoOpenTicket_WhenAClosedIncidentArrives_ThenNothingIsCreated", async () => {
    expect(await alerts.received(project, incident("api 5xx", "closed"))).toBe("ignored");
    expect(await all()).toHaveLength(0);
  });

  it("GivenTheTicketWasClosed_WhenThePolicyFiresAgain_ThenANewTicket", async () => {
    await alerts.received(project, incident());
    const first = (await all())[0]!;
    await tracker.updateTicket(project.id, first.id, { fields: { archived: true } }, "system");
    expect(await alerts.received(project, incident())).toBe("created");
    expect(await all()).toHaveLength(2);
  });

  it.each(["done", "cancelled"] as const)(
    "GivenTheTicketMovedTo%s_WhenThePolicyFiresAgain_ThenANewTicket",
    async (to) => {
      await alerts.received(project, incident());
      const first = (await all())[0]!;
      await tracker.updateTicket(
        project.id,
        first.id,
        { stage: { to, forced: true, reason: null } },
        "system",
      );
      expect(await alerts.received(project, incident())).toBe("created");
      expect(await all()).toHaveLength(2);
    },
  );

  it("GivenTheTicketCanNoLongerBeRead_WhenThePolicyFiresAgain_ThenANewTicket", async () => {
    await alerts.received(project, incident());
    vi.spyOn(tracker, "getTicket").mockResolvedValueOnce(null);
    expect(await alerts.received(project, incident())).toBe("created");
    expect(await all()).toHaveLength(2);
  });

  it("GivenTheTicketIsOpen_WhenThePolicyFiresAgain_ThenACommentNotASecondTicket", async () => {
    await alerts.received(project, incident());
    const first = (await all())[0]!;
    await tracker.updateTicket(
      project.id,
      first.id,
      { stage: { to: "in_progress", forced: true, reason: null } },
      "system",
    );
    expect(await alerts.received(project, incident())).toBe("commented");
    expect(await all()).toHaveLength(1);
  });

  it("GivenTheTicketClosesAfterTheRead_WhenTheClaimRuns_ThenTheNewerTicketStillHoldsThePolicy", async () => {
    // The pre-read saw ticket A ended, but the ledger already points at a newer open ticket B.
    await alerts.received(project, incident());
    const a = (await all())[0]!;
    await tracker.updateTicket(project.id, a.id, { fields: { archived: true } }, "system");
    const realGet = ledger.get.bind(ledger);
    vi.spyOn(ledger, "get").mockImplementationOnce(async (id) => {
      const before = await realGet(id);
      // Another delivery opens ticket B between this read and the claim.
      expect(
        await new AlertTickets({ ledger, tracker, tickets, now: () => new Date(clock) }).received(
          project,
          incident(),
        ),
      ).toBe("created");
      return before;
    });
    expect(await alerts.received(project, incident())).toBe("commented");
    expect(await all()).toHaveLength(2);
  });

  it("GivenAFreshReservation_WhenARepeatArrives_ThenBusyAndNoTicket", async () => {
    await ledger.update(project.id, () => ({
      state: {
        records: [
          { policy: "api 5xx", ticketId: null, ticketKey: null, at: new Date(clock).toISOString() },
        ],
      },
      result: null,
    }));
    expect(await alerts.received(project, incident())).toBe("busy");
    expect(await all()).toHaveLength(0);
    clock += 10 * 60_000;
    expect(await alerts.received(project, incident())).toBe("created");
  });

  it("GivenTwoDeliveriesAtOnce_WhenBothArrive_ThenAtMostOneTicket", async () => {
    const outcomes = await Promise.all([
      alerts.received(project, incident()),
      alerts.received(project, incident()),
    ]);
    expect(await all()).toHaveLength(1);
    expect(outcomes).toContain("created");
  });

  it("GivenTheDailyCap_WhenMoreAlertsArrive_ThenNoMoreTicketsAndTheLastSaysSo", async () => {
    for (let i = 0; i < ALERT_TICKET_DAILY_CAP + 2; i += 1) {
      await alerts.received(project, incident(`policy ${i}`));
    }
    const list = await all();
    expect(list).toHaveLength(ALERT_TICKET_DAILY_CAP);
    const last = list.find((t) => t.title.endsWith(`policy ${ALERT_TICKET_DAILY_CAP - 1}`));
    expect(last?.body).toContain("The cap is reached");
    expect(list.filter((t) => t.body.includes("The cap is reached"))).toHaveLength(1);
    expect(await alerts.received(project, incident("another"))).toBe("capped");
    clock += 24 * 60 * 60_000 + 1;
    expect(await alerts.received(project, incident("another"))).toBe("created");
  });

  it("GivenACreateFails_WhenRetried_ThenTheReservationIsFreedAndTheRetryCreates", async () => {
    const create = vi.spyOn(tickets, "create").mockRejectedValueOnce(new Error("down"));
    await expect(alerts.received(project, incident())).rejects.toThrow("down");
    create.mockRestore();
    expect(await alerts.received(project, incident())).toBe("created");
  });

  it("GivenADeployKindNoneProject_WhenAnAlertArrives_ThenATicketOpensAsForAnyProject", async () => {
    expect(project.deployKind).toBe("none");
    expect(await alerts.received(project, incident())).toBe("created");
  });
});

describe("cleanAlertText", () => {
  it("GivenEmailsAndSecrets_WhenCleaned_ThenRemoved", () => {
    const out = cleanAlertText(
      "owner a.b@example.com token=abc123 key ghp_abcdefghijklmnopqrstuvwxyz0123 AKIAABCDEFGHIJKLMNOP",
    );
    expect(out).not.toContain("example.com");
    expect(out).not.toContain("abc123");
    expect(out).not.toContain("ghp_");
    expect(out).not.toContain("AKIA");
    expect(out).toContain("[email removed]");
    expect(out).toContain("token=[secret removed]");
  });

  it("GivenBackticksAndNewlines_WhenCleaned_ThenOneSafeLine", () => {
    expect(cleanAlertText("a`b\n\n[x](http://e)")).toBe("a'b [x](http://e)");
  });

  it("GivenLongText_WhenCleaned_ThenCapped", () => {
    expect(cleanAlertText("x ".repeat(1000))).toHaveLength(ALERT_FIELD_MAX);
  });
});

describe("alertTicket", () => {
  const project = { name: "Medi" } as Project;

  it("GivenHugeFields_WhenBuilt_ThenEachFieldAndTheBodyAreCapped", () => {
    const labels = Object.fromEntries(
      Array.from({ length: 50 }, (_, i) => [`k${i}`, "v ".repeat(400)]),
    );
    const t = alertTicket(
      project,
      incident("p ".repeat(500), "open", {
        condition_name: "c ".repeat(500),
        resource: { type: "t", labels },
      }),
      true,
    );
    expect(t.title.length).toBeLessThanOrEqual(120);
    expect(t.body!.length).toBeLessThanOrEqual(ALERT_BODY_MAX);
    expect(t.body).not.toContain("k20=");
  });

  it("GivenANonConsoleLink_WhenBuilt_ThenTheLinkIsDropped", () => {
    const t = alertTicket(project, incident("p", "open", { url: "https://evil.example/x" }), false);
    expect(t.body).not.toContain("evil.example");
    expect(t.body).toContain("(no console link)");
  });
});

describe("alertIdentityInUse", () => {
  const OWN = "alerts-push@medi-prod.iam.gserviceaccount.com";

  it("GivenNeverSetAndAProdProject_WhenRead_ThenTheDefaultPushAccount", () => {
    expect(alertIdentityInUse({ alertIdentity: null, gcpProdProjectId: "medi-prod" })).toBe(
      "ai-alerts-push@medi-prod.iam.gserviceaccount.com",
    );
  });

  it("GivenNeverSetAndNoProdProject_WhenRead_ThenNone", () => {
    expect(alertIdentityInUse({ alertIdentity: null, gcpProdProjectId: null })).toBeNull();
  });

  it("GivenTurnedOff_WhenRead_ThenNoneEvenWithAProdProject", () => {
    expect(alertIdentityInUse({ alertIdentity: "off", gcpProdProjectId: "medi-prod" })).toBeNull();
  });

  it("GivenTheOwnersOwn_WhenRead_ThenItWins", () => {
    expect(alertIdentityInUse({ alertIdentity: OWN, gcpProdProjectId: "other-prod" })).toBe(OWN);
  });

  it("GivenAProdProjectIdThatIsNoServiceAccountDomain_WhenRead_ThenNone", () => {
    for (const id of ["Medi-Prod", "x", "medi_prod", "medi-prod.evil.com/x", ""]) {
      expect(defaultAlertIdentity({ gcpProdProjectId: id })).toBeNull();
    }
  });
});
