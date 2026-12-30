import { describe, expect, it } from "vitest";
import { AlertIdentity, AlertIncident, type AlertTicketRecord } from "../entities/alert-tickets";
import { InMemoryAlertTicketLedger } from "./alert-tickets";

// The same cases run against Firestore in packages/store (alert-ticket-ledger.firestore.test.ts).
const rec = (policy: string): AlertTicketRecord => ({
  policy,
  ticketId: null,
  ticketKey: null,
  at: "2026-12-29T10:00:00.000Z",
});

describe("InMemoryAlertTicketLedger", () => {
  it("GivenNothingStored_WhenRead_ThenNull", async () => {
    expect(await new InMemoryAlertTicketLedger().get("p")).toBeNull();
  });

  it("GivenAnUpdate_WhenRead_ThenThatProjectsStateComesBackAndOthersStayEmpty", async () => {
    const ledger = new InMemoryAlertTicketLedger();
    expect(await ledger.update("p", () => ({ state: { records: [rec("a")] }, result: 1 }))).toBe(1);
    expect(await ledger.get("p")).toEqual({ records: [rec("a")] });
    expect(await ledger.get("q")).toBeNull();
  });

  it("GivenConcurrentAppends_WhenAllFinish_ThenNoneIsLost", async () => {
    const ledger = new InMemoryAlertTicketLedger();
    await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        ledger.update("p", (s) => ({
          state: { records: [...(s?.records ?? []), rec(`a${i}`)] },
          result: null,
        })),
      ),
    );
    expect((await ledger.get("p"))?.records).toHaveLength(5);
  });

  it("GivenAnInvalidState_WhenUpdated_ThenRejectedAndNothingChanges", async () => {
    const ledger = new InMemoryAlertTicketLedger();
    await ledger.update("p", () => ({ state: { records: [rec("a")] }, result: null }));
    await expect(
      ledger.update("p", () => ({ state: { records: [rec("")] }, result: null })),
    ).rejects.toThrow();
    expect((await ledger.get("p"))?.records).toEqual([rec("a")]);
  });
});

describe("AlertIdentity", () => {
  it("GivenAServiceAccountEmail_WhenParsed_ThenAccepted", () => {
    expect(AlertIdentity.safeParse("alerts-push@my-proj-123.iam.gserviceaccount.com").success).toBe(
      true,
    );
  });

  it("GivenAPersonsEmail_WhenParsed_ThenRefused", () => {
    expect(AlertIdentity.safeParse("someone@example.com").success).toBe(false);
  });
});

describe("AlertIncident", () => {
  it("GivenDocumentation_WhenParsed_ThenItsContentIsKept", () => {
    const parsed = AlertIncident.parse({
      incident: { policy_name: "p", state: "open", documentation: { content: "line" } },
    });
    expect(parsed.incident.documentation?.content).toBe("line");
  });

  it("GivenMalformedDocumentation_WhenParsed_ThenDroppedAndTheIncidentKept", () => {
    const parsed = AlertIncident.safeParse({
      incident: { policy_name: "p", state: "open", documentation: { content: 42 } },
    });
    expect(parsed.success).toBe(true);
    expect(parsed.data?.incident.documentation).toBeNull();
  });

  it("GivenAnUpperCaseState_WhenParsed_ThenLowerCased", () => {
    const parsed = AlertIncident.parse({ incident: { policy_name: "p", state: "OPEN" } });
    expect(parsed.incident.state).toBe("open");
  });

  it("GivenAnUnknownState_WhenParsed_ThenRefused", () => {
    expect(AlertIncident.safeParse({ incident: { policy_name: "p", state: "x" } }).success).toBe(
      false,
    );
  });
});
