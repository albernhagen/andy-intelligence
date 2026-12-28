import type { OpenPullRequest } from "@andy/contracts";
import { describe, expect, it } from "vitest";
import {
  appPrNumber,
  isNonSessionOwnerTicket,
  isOwnerTicket,
  isOwnerTicketFor,
  ownedPrNumber,
} from "./pr-owner-tickets";
import { ownerTicket } from "./unowned-prs";

const REPO = "albernhagen/andy-intelligence";
const pr = (authorKind: OpenPullRequest["authorKind"], headRef: string): OpenPullRequest => ({
  number: 12,
  url: `https://github.com/${REPO}/pull/12`,
  draft: false,
  fromFork: false,
  headRef,
  headSha: "a".repeat(40),
  bodyFirstLine: "",
  title: "x",
  author: "someone",
  authorKind,
  createdAt: "2026-12-28T00:00:00.000Z",
});

describe("owner tickets (AI-1310)", () => {
  it("GivenAnAppPrTicket_WhenItsPrLineIsRead_ThenOnlyThatExactPrMatches", () => {
    const t = { title: "App PR: Platform files", body: `x\n\nPR: ${REPO}#12` };
    expect(appPrNumber(t, REPO)).toBe(12);
    expect(ownedPrNumber(t, REPO)).toBe(12);
    expect(isOwnerTicketFor(t, REPO, 12)).toBe(true);
    expect(isOwnerTicketFor(t, REPO, 1)).toBe(false);
    expect(isOwnerTicketFor(t, "o/other", 12)).toBe(false);
    expect(appPrNumber({ title: "App PR: x", body: "no line" }, REPO)).toBeNull();
    expect(appPrNumber({ title: "Other", body: `PR: ${REPO}#12` }, REPO)).toBeNull();
  });

  it("GivenOwnerTicketsOfEachKind_WhenClassified_ThenOnlySessionOnesAreSessionWork", () => {
    const session = ownerTicket(REPO, pr("user", "claude/x"), "session");
    const app = ownerTicket(REPO, pr("app", "baseline/u"), "app");
    expect(isNonSessionOwnerTicket(session)).toBe(false);
    expect(isNonSessionOwnerTicket(app)).toBe(true);
    expect(isNonSessionOwnerTicket({ title: "App PR: x" })).toBe(true);
    expect(ownedPrNumber({ ...app, body: app.body ?? "" }, REPO)).toBe(12);
    expect(isOwnerTicket({ title: "AI-1: something" })).toBe(false);
    expect(ownedPrNumber({ title: "AI-1: something", body: "" }, REPO)).toBeNull();
  });
});
