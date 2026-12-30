import { readFileSync } from "node:fs";
import { InMemoryCodeHost, InMemoryWorkTracker } from "@andy/contracts";
import { systemReasonOf } from "@andy/domain";
import { beforeEach, describe, expect, it } from "vitest";
import { BASELINE_CLI } from "../../../../platform/baseline/files.mjs";
import { CONFIG_FILES } from "../../../../platform/baseline/github.mjs";
import { BASELINE_SOURCE } from "./registration";
import { SettingsRollout } from "./settings-rollout";
import {
  NEEDS_YOU_TITLE,
  openSettingsTicket,
  settingsTicketBody,
  settingsTicketRows,
  upsertRows,
  withoutRepo,
} from "./settings-ticket";

/** AI-1408: the "Platform GitHub settings not applied" ticket's text, one entry per repo. */

const ROOT = new URL("../../../../", import.meta.url);
const SHA = "d".repeat(40);
const WEB = "albernhagen/web";
const MEDI = "albernhagen/medi";

describe("settings ticket body", () => {
  it("GivenRows_WhenWritten_ThenApplySettingsLeadsAndTheCommandComesLast", () => {
    const body = settingsTicketBody("web", [{ repo: WEB, reason: "HTTP 403 (applying v1)" }]);
    expect(body.startsWith("**Press Apply settings** on [Settings → Platform files]")).toBe(true);
    expect(body).toContain("(/p/web/settings#baseline)");
    const entry = body.indexOf(`- ${WEB}: HTTP 403 (applying v1)`);
    expect(entry).toBeGreaterThan(0);
    expect(body.indexOf("https://github.com/settings/installations")).toBeGreaterThan(entry);
    expect(body.indexOf(`${BASELINE_CLI} apply ${WEB}`)).toBeGreaterThan(
      body.indexOf("https://github.com/settings/installations"),
    );
  });

  it("GivenAWrittenBody_WhenRead_ThenTheSameRowsComeBack", () => {
    const rows = [
      { repo: WEB, reason: "HTTP 403 (applying v1)" },
      { repo: MEDI, reason: null },
    ];
    expect(settingsTicketRows(settingsTicketBody("web", rows))).toEqual([
      rows[0],
      { repo: MEDI, reason: "no reason recorded" },
    ]);
  });

  it("GivenRows_WhenARepoIsUpsertedOrDropped_ThenItHasOneEntryOrNone", () => {
    const rows = [{ repo: WEB, reason: "old" }];
    expect(upsertRows(rows, [{ repo: "Albernhagen/Web", reason: "new" }])).toEqual([
      { repo: "Albernhagen/Web", reason: "new" },
    ]);
    expect(upsertRows(rows, [{ repo: MEDI, reason: "x" }])).toHaveLength(2);
    expect(withoutRepo(rows, "ALBERNHAGEN/WEB")).toEqual([]);
  });

  it("GivenABodyInTheOldShape_WhenRead_ThenEachRepoOnceWithItsLastReason", () => {
    // MEDI-258: an entry and command were added per failure, so one repo was named twice.
    const old = [
      "The App couldn't apply the v1.3.0 platform GitHub settings:",
      "",
      `- ${WEB}: not done within 3 s`,
      "",
      "```bash",
      `${BASELINE_CLI} apply ${WEB}`,
      "```",
      "",
      "The App couldn't apply the v1.3.1 platform GitHub settings:",
      "",
      `- ${WEB}: not done within 3 s again`,
    ].join("\n");
    expect(settingsTicketRows(old)).toEqual([{ repo: WEB, reason: "not done within 3 s again" }]);
    expect(settingsTicketRows("older failure")).toEqual([]);
  });
});

describe("settings ticket on a rollout failure", () => {
  let host: InMemoryCodeHost;
  let tracker: InMemoryWorkTracker;

  /** A rollout whose every repo fails with `error`. */
  const failing = (error: string) =>
    new (class extends SettingsRollout {
      override applyTo = () => Promise.reject(new Error(error));
    })(host, tracker);

  beforeEach(async () => {
    host = new InMemoryCodeHost([
      { fullName: BASELINE_SOURCE, defaultBranch: "main", private: false, url: "https://x" },
    ]);
    const own = new Map<string, string>();
    for (const f of CONFIG_FILES) {
      const p = `platform/baseline/github/${f}`;
      own.set(p, readFileSync(new URL(p, ROOT), "utf8"));
    }
    host.repoFiles.set(BASELINE_SOURCE.toLowerCase(), own);
    tracker = new InMemoryWorkTracker();
    await tracker.createProject({ name: "Web", key: "WEB", repos: [WEB] });
  });

  it("GivenTheSameRepoFailsAgain_WhenTicketed_ThenItsOneEntryTakesTheNewReason", async () => {
    await failing("HTTP 422 first").rollOut(SHA, "v1.4.0");
    await failing("HTTP 422 second").rollOut(SHA, "v1.5.0");
    const tickets = await tracker.listTickets("web");
    expect(tickets).toHaveLength(1);
    const body = tickets[0]?.body ?? "";
    expect(body.split(`- ${WEB}: `)).toHaveLength(2);
    expect(body.split(`apply ${WEB}`)).toHaveLength(2);
    expect(body).toContain(`- ${WEB}: HTTP 422 second (applying v1.5.0)`);
    expect(body).not.toContain("first");
    expect(await openSettingsTicket(tracker, "web")).toEqual({
      key: tickets[0]?.key,
      repos: [{ repo: WEB, reason: "HTTP 422 second (applying v1.5.0)" }],
    });
  });

  it("GivenATicketInTheOldShape_WhenTheRepoFailsAgain_ThenItIsRewrittenWithOneEntry", async () => {
    const old = [
      `- ${WEB}: not done within 3 s`,
      "```bash",
      `${BASELINE_CLI} apply ${WEB}`,
      "```",
      `- ${WEB}: not done within 3 s again`,
    ].join("\n");
    await tracker.createTicket(
      "web",
      {
        title: NEEDS_YOU_TITLE,
        type: "chore",
        body: old,
        needsAttention: true,
        needsYouReason: systemReasonOf("todo", "Repo settings couldn't be applied.", new Date()),
      },
      "system",
    );
    await failing("HTTP 422").rollOut(SHA, "v1.4.0");
    const [ticket] = await tracker.listTickets("web");
    expect(ticket?.body.split(`- ${WEB}: `)).toHaveLength(2);
    expect(ticket?.body.startsWith("**Press Apply settings**")).toBe(true);
    expect(ticket?.body).toContain(`- ${WEB}: HTTP 422 (applying v1.4.0)`);
  });
});
