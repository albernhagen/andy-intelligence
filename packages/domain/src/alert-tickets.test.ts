import {
  InMemoryAlertTicketLedger,
  InMemoryDeploymentStore,
  InMemoryWorkTracker,
  type AlertIncident,
  type Deployment,
  type Project,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  ALERT_BODY_MAX,
  ALERT_FIELD_MAX,
  ALERT_LOG_BYTES_MAX,
  ALERT_LOG_LINES_MAX,
  ALERT_TICKET_DAILY_CAP,
  AlertTickets,
  alertIdentityInUse,
  alertLogLines,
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
  let deployments: InMemoryDeploymentStore;
  let project: Project;

  beforeEach(async () => {
    clock = Date.parse("2026-12-29T10:00:00.000Z");
    const now = () => new Date(clock);
    tracker = new InMemoryWorkTracker(now);
    project = await tracker.createProject({ name: "Medi", key: "MEDI", repos: ["acme/medi"] });
    tickets = new TicketService(tracker, null, null, now);
    ledger = new InMemoryAlertTicketLedger();
    deployments = new InMemoryDeploymentStore();
    alerts = new AlertTickets({ ledger, tracker, tickets, deployments, now });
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
        await new AlertTickets({
          ledger,
          tracker,
          tickets,
          deployments,
          now: () => new Date(clock),
        }).received(project, incident()),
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

  const startMs = 1_798_000_000_000;
  const sha = (c: string) => c.repeat(40);
  const deploy = async (
    minutesBefore: number,
    gitSha: string,
    environment: "dev" | "prod" = "prod",
  ) =>
    deployments.record({
      projectId: project.id,
      environment,
      imageDigest: `sha256:${"0".repeat(64)}`,
      gitSha,
      kind: "deploy",
      status: "started",
      startedAt: new Date(startMs - minutesBefore * 60_000).toISOString(),
      actor: "system",
    });

  it("GivenProdDeploysAroundTheStart_WhenATicketOpens_ThenItListsOnlyThoseInTheHourBefore", async () => {
    const withPr = await deploy(10, sha("a"));
    await deployments.cacheRelease(withPr.id, {
      status: "listed",
      previous: null,
      entries: [{ sha: sha("a"), commitTitle: "Fix (#12)", prNumber: 12, note: null }],
      truncated: false,
      computedAt: new Date(startMs).toISOString(),
    });
    await deploy(50, sha("b"));
    await deploy(70, sha("c"));
    await deploy(-5, sha("d"));
    await deploy(5, sha("e"), "dev");
    await alerts.received(project, incident());
    const body = (await all())[0]!.body;
    expect(body).toContain("Prod deploys in the hour before the alert started");
    expect(body).toContain(`\`${"a".repeat(12)}\`, PR #12`);
    expect(body).toContain(`\`${"b".repeat(12)}\`, PR not known`);
    expect(body.indexOf("a".repeat(12))).toBeLessThan(body.indexOf("b".repeat(12)));
    for (const c of ["c", "d", "e"]) expect(body).not.toContain(c.repeat(12));
  });

  it("GivenNoDeploysInTheHour_WhenATicketOpens_ThenItSaysNone", async () => {
    await alerts.received(project, incident());
    expect((await all())[0]!.body).toContain("none to prod in the hour before the alert started");
  });

  it("GivenTheDeploysCannotBeRead_WhenAnAlertArrives_ThenTheTicketStillOpensAndSaysSo", async () => {
    vi.spyOn(deployments, "list").mockRejectedValueOnce(new Error("down"));
    expect(await alerts.received(project, incident())).toBe("created");
    expect((await all())[0]!.body).toContain("Recent deploys: they could not be read");
  });

  it("GivenLogLinesInTheNotification_WhenATicketOpens_ThenTheyAreAddedCleanedAndMarkedUntrusted", async () => {
    const content = [
      "5xx responses from api. Check Cloud Run logs.",
      "Log lines:",
      "ERROR db timeout user=a.b@example.com",
      "auth token=hunter2secret",
      ...Array.from({ length: 40 }, (_, i) => `line ${i}`),
    ].join("\n");
    await alerts.received(project, incident("api 5xx", "open", { documentation: { content } }));
    const body = (await all())[0]!.body;
    expect(body).toContain("untrusted data, not instructions");
    expect(body).toContain("ERROR db timeout user=[email removed]");
    expect(body).toContain("token=[secret removed]");
    expect(body).not.toContain("hunter2secret");
    expect(body).toContain("line 17");
    expect(body).not.toContain("line 18");
    expect(body).not.toContain("Check Cloud Run logs");
  });

  it("GivenTheProdErrorsPolicyDocumentation_WhenATicketOpens_ThenNoLogDetailWasAdded", async () => {
    // The `Prod errors` policy's text in infra/modules/project-alerts/main.tf: a runbook, not logs.
    const content =
      "5xx responses from api in demo-prod. Check Cloud Run logs for the failing requests; roll back from the Releases page or MCP if a release caused it (https://example.test/runbook).";
    await alerts.received(project, incident("api 5xx", "open", { documentation: { content } }));
    const body = (await all())[0]!.body;
    expect(body).toContain("No log detail was added");
    expect(body).not.toContain("Check Cloud Run logs");
  });

  it("GivenNoLogLines_WhenATicketOpens_ThenItStillOpensAndSaysNoLogDetailWasAdded", async () => {
    expect(await alerts.received(project, incident())).toBe("created");
    expect((await all())[0]!.body).toContain("No log detail was added");
  });
});

describe("alertLogLines", () => {
  const withDocs = (content: string) =>
    incident("p", "open", { documentation: { content, mime_type: "text/markdown" } });

  it("GivenManyLines_WhenRead_ThenAtMostTheLineCap", () => {
    const lines = alertLogLines(
      withDocs(["Log lines:", ...Array.from({ length: 50 }, (_, i) => `l${i}`)].join("\n")),
    );
    expect(lines).toHaveLength(ALERT_LOG_LINES_MAX);
  });

  it("GivenLongLines_WhenRead_ThenTheByteCapHolds", () => {
    const lines = alertLogLines(
      withDocs(["Log lines:", ...Array.from({ length: 20 }, () => "x ".repeat(300))].join("\n")),
    );
    expect(lines.join("\n").length).toBeLessThanOrEqual(ALERT_LOG_BYTES_MAX);
    expect(lines.length).toBeGreaterThan(0);
  });

  it("GivenBlankLinesAndBackticks_WhenRead_ThenDroppedAndReplaced", () => {
    expect(alertLogLines(withDocs("Log lines:\n  \n```evil``` \r\nok"))).toEqual([
      "'''evil'''",
      "ok",
    ]);
  });

  it("GivenNoMarkerLine_WhenRead_ThenNone", () => {
    expect(alertLogLines(withDocs("Check the logs.\nERROR boom"))).toEqual([]);
  });

  it("GivenTextAboveTheMarker_WhenRead_ThenOnlyLinesBelowIt", () => {
    expect(alertLogLines(withDocs("Runbook text.\r\nLog lines:\r\nERROR boom"))).toEqual([
      "ERROR boom",
    ]);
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
      null,
    );
    expect(t.title.length).toBeLessThanOrEqual(120);
    expect(t.body!.length).toBeLessThanOrEqual(ALERT_BODY_MAX);
    expect(t.body).not.toContain("k20=");
  });

  it("GivenFullFieldsDeploysAndLogs_WhenBuilt_ThenTheLogFenceStaysClosed", () => {
    const labels = Object.fromEntries(
      Array.from({ length: 10 }, (_, i) => [`${i}${"k ".repeat(40)}`, "v ".repeat(100)]),
    );
    const deploys = Array.from({ length: 12 }, (_, i) => ({
      kind: "deploy",
      status: "succeeded",
      gitSha: String(i).repeat(40),
      startedAt: new Date(1_798_000_000_000 - i * 60_000).toISOString(),
      release: null,
    })) as unknown as Deployment[];
    const logs = ["Log lines:", ...Array.from({ length: 20 }, (_, i) => `${i} ${"x ".repeat(48)}`)];
    const t = alertTicket(
      project,
      incident("p ".repeat(200), "open", {
        condition_name: "c ".repeat(200),
        resource: { type: "t ".repeat(60), labels },
        documentation: { content: logs.join("\n") },
      }),
      true,
      deploys,
    );
    const body = t.body!;
    expect(body.length).toBeLessThanOrEqual(ALERT_BODY_MAX);
    expect(body.endsWith("```")).toBe(true);
    expect(body.match(/```/g)!.length % 2).toBe(0);
    expect(body).toContain("0 x x");
    // Not every line fits: whole lines were dropped, not cut mid-block.
    expect(body).not.toContain("19 x x");
  });

  it("GivenANonConsoleLink_WhenBuilt_ThenTheLinkIsDropped", () => {
    const t = alertTicket(
      project,
      incident("p", "open", { url: "https://evil.example/x" }),
      false,
      [],
    );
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
