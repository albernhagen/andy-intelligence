import type { HeadCheck } from "@andy/contracts";
import { describe, expect, it } from "vitest";
import {
  EXCERPT_CHARS,
  EXCERPT_LINES,
  MAX_CHANGES,
  contextGaps,
  contextSections,
  fenced,
  firstErrors,
  flagUnreadable,
  readBotFixContext,
} from "./bot-fix-context";
import { patchReads } from "./unowned-prs-supersede";

const REPO = "albernhagen/andy-intelligence";
const failedRun = (name: string, id: number | null): HeadCheck => ({
  name,
  status: "completed",
  conclusion: "failure",
  sourceId: null,
  id,
});
const red = (...headChecks: HeadCheck[]) => ({
  checks: { failed: headChecks.map((c) => c.name), failedAt: null, waiting: [] },
  headChecks,
  patches: patchReads(),
});
const npmPatch = {
  path: "package.json",
  previousPath: null,
  patch: `-    "vite": "^7.1.0",\n+    "vite": "^7.2.0",`,
};

describe("firstErrors", () => {
  it("GivenALogWithNoErrorLine_WhenExcerpted_ThenItsLastLinesAreQuoted", () => {
    const log = Array.from({ length: 30 }, (_, i) => `step ${i}`).join("\n");
    const out = firstErrors(log).split("\n");
    expect(out).toHaveLength(EXCERPT_LINES);
    expect(out.at(-1)).toBe("step 29");
  });

  it("GivenLongErrorLines_WhenExcerpted_ThenTheCharacterCapHolds", () => {
    const log = `error: ${"x".repeat(5_000)}\nerror: again`;
    expect(firstErrors(log)).toHaveLength(EXCERPT_CHARS);
  });

  it("GivenABenignErrorMentionBeforeTheFailure_WhenExcerpted_ThenItStartsAtTheFailureMarker", () => {
    const filler = Array.from({ length: 25 }, (_, i) => `step ${i}`);
    const log = ["0 errors, 3 warnings", ...filler, "##[error]Process completed with exit code 1."];
    expect(firstErrors(log.join("\n")).split("\n")[0]).toBe(
      "##[error]Process completed with exit code 1.",
    );
  });

  it("GivenHiddenCharacters_WhenExcerpted_ThenTheyAreRemoved", () => {
    expect(firstErrors("Error: a\u202eb\u0007c")).toBe("Error: abc");
  });
});

describe("fenced", () => {
  it("GivenTextWithBackticks_WhenFenced_ThenTheFenceIsLongerThanAnyRunInIt", () => {
    expect(fenced("a ````` b")).toBe("``````text\na ````` b\n``````");
    expect(fenced("plain")).toBe("```text\nplain\n```");
    expect(fenced("1.0.0\u202e")).toBe("```text\n1.0.0\n```");
  });
});

describe("readBotFixContext", () => {
  const host = (over: Partial<Record<"patches" | "log", unknown>> = {}) => ({
    listChangedPatches: async () => {
      if (over.patches instanceof Error) throw over.patches;
      return (over.patches ?? { items: [npmPatch], complete: true }) as never;
    },
    checkLog: async () => {
      if (over.log instanceof Error) throw over.log;
      return (over.log === undefined ? "Error: boom" : over.log) as string | null;
    },
  });

  it("GivenReadablePatchesAndLog_WhenRead_ThenEachBumpAndCheckErrorIsThere", async () => {
    const c = await readBotFixContext(host(), REPO, 1, red(failedRun("ci", 7)));
    expect(c).toEqual({
      changes: [{ file: "package.json", name: "vite", from: "^7.1.0", to: "^7.2.0" }],
      errors: [{ name: "ci", excerpt: "Error: boom" }],
    });
    expect(contextGaps(c)).toEqual([]);
    expect(contextSections(c, 1, "").join("\n")).toContain(
      "package.json: vite from ^7.1.0 to ^7.2.0",
    );
  });

  it("GivenFailedOrPartialReads_WhenRead_ThenTheGapsAreNamedNotGuessed", async () => {
    const thrown = await readBotFixContext(
      host({ patches: new Error("502"), log: new Error("404") }),
      REPO,
      1,
      red(failedRun("ci", 7)),
    );
    expect(contextGaps(thrown)).toEqual(["changed dependencies", "failing check's log"]);
    const partial = await readBotFixContext(
      host({ patches: { items: [npmPatch], complete: false } }),
      REPO,
      1,
      red(failedRun("ci", null)),
    );
    expect(partial).toEqual({ changes: null, errors: [{ name: "ci", excerpt: null }] });
    expect(contextSections(partial, 1, "").join("\n")).toContain("`ci`: its log couldn't be read.");
  });

  it("GivenMoreBumpsThanTheCap_WhenRead_ThenTheChangesCountAsUnreadable", async () => {
    const patch = Array.from(
      { length: MAX_CHANGES + 1 },
      (_, i) => `-    "pkg${i}": "^1.0.0",\n+    "pkg${i}": "^1.1.0",`,
    ).join("\n");
    const c = await readBotFixContext(
      host({ patches: { items: [{ ...npmPatch, patch }], complete: true } }),
      REPO,
      1,
      red(failedRun("ci", 7)),
    );
    expect(c.changes).toBeNull();
    expect(contextGaps(c)).toEqual(["changed dependencies"]);
    expect(contextSections(c, 1, "").join("\n")).toContain(`listed more than ${MAX_CHANGES}`);
  });

  it("GivenAnUnsafeCheckName_WhenRead_ThenItIsLeftOut", async () => {
    const c = await readBotFixContext(
      host(),
      REPO,
      1,
      red(failedRun("[x](https://evil.example)", 7)),
    );
    expect(c.errors).toEqual([]);
    expect(contextSections(c, 1, "").join("\n")).not.toContain("evil");
  });
});

describe("recovery after Andy fills the gaps", () => {
  it("GivenAFlaggedTicket_WhenAndyReplacesTheUnreadLines_ThenTheStopRuleNoLongerApplies", async () => {
    const unread = { changes: null, errors: [{ name: "ci", excerpt: "Error: boom" }] };
    const notes: string[] = [];
    const tracker = {
      updateTicket: async (...args: unknown[]) => {
        notes.push(JSON.stringify(args));
        return {} as never;
      },
      addComment: async (...args: unknown[]) => {
        notes.push(JSON.stringify(args));
        return {} as never;
      },
    };
    const ticket = { projectId: "p", id: "t", key: "AI-1" };
    expect(await flagUnreadable(tracker, ticket, unread, "PR #1", new Date(0))).toBe(true);
    expect(notes.join("\n")).toContain("Edit this ticket's description: replace each");
    const body = contextSections(unread, 1, "").join("\n\n");
    expect(body).toContain("If this ticket still says");
    const edited = body.replace(/^Changed dependencies: couldn't be read.*$/m, "vite 7.1 to 7.2");
    expect(edited).not.toMatch(/Changed dependencies: couldn't be read/);
  });
});
