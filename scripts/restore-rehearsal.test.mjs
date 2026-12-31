// AI-1514: the restore rehearsal against a fake Firestore REST API that keeps state between calls.
/* global Response, URL */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  LIVE,
  PROJECT,
  assertAllowed,
  assertTemporary,
  costText,
  defaultTarget,
  firestoreApi,
  gcloudToken,
  newestBackup,
  parseArgs,
  run,
} from "./restore-rehearsal.mjs";

const TARGET = "restore-rehearsal-test";
const BASE = `projects/${PROJECT}`;
const OLD = "2026-12-30T08:00:00.123456Z";
const SNAPSHOT = "2026-12-31T08:00:00.123456Z";
const backup = (id, snapshotTime, over = {}) => ({
  name: `${BASE}/locations/us-central1/backups/${id}`,
  database: `${BASE}/databases/${LIVE}`,
  snapshotTime,
  state: "READY",
  stats: { sizeBytes: String(2 ** 29) },
  ...over,
});
const ticket = (createdAt, v = 4) => ({ createdAt, v });
const BEFORE = "2026-12-30T10:00:00.000Z";
const AFTER = "2026-12-31T09:00:00.000Z";

/** Firestore holding `live` (project id to tickets); a restore creates a database with `copy`. */
function firestore(over = {}) {
  const s = {
    live: { ai: [ticket(BEFORE), ticket(BEFORE), ticket(AFTER)], web: [ticket(BEFORE)] },
    copy: { ai: [ticket(BEFORE), ticket(BEFORE)], web: [ticket(BEFORE)] },
    backups: [backup("old", OLD), backup("new", SNAPSHOT)],
    others: {},
    locked: false,
    polls: 2,
    opError: undefined,
    expireTokenAt: undefined,
    failGets: 0,
    // The network drops for good once a request to a path matching this is answered.
    downAfter: undefined,
    down: false,
    calls: [],
    ...over,
  };
  s.dbs = { [LIVE]: { data: s.live, locked: true }, ...s.others };
  const op = (done) => ({
    name: `${BASE}/databases/${TARGET}/operations/1`,
    done,
    ...(done && s.opError && { error: { message: s.opError } }),
  });

  function query(path, q) {
    const [, db, , project] =
      /\/databases\/([^/]+)\/documents(\/projects\/([^:]+))?:/.exec(path) ?? [];
    const { data } = s.dbs[db];
    if (q.structuredAggregationQuery) {
      const { where } = q.structuredAggregationQuery.structuredQuery;
      const by = where?.fieldFilter.value.stringValue;
      const n = (data[project] ?? []).filter((t) => !by || t.createdAt <= by).length;
      return [{ result: { aggregateFields: { n: { integerValue: String(n) } } } }];
    }
    const [{ collectionId }] = q.structuredQuery.from;
    if (collectionId === "projects")
      return Object.keys(data).map((id) => ({
        document: { name: `${BASE}/databases/${db}/documents/projects/${id}` },
      }));
    const top = Math.max(0, ...(data[project] ?? []).map((t) => t.v));
    // Firestore answers an empty query with one row that has no document.
    if (!top) return [{ readTime: SNAPSHOT }];
    return [{ document: { fields: { _v: { integerValue: String(top) } } } }];
  }

  function answer(method, path, body) {
    if (path === `${BASE}/databases`)
      return {
        databases: Object.entries(s.dbs).map(([id, d]) => ({
          name: `${BASE}/databases/${id}`,
          deleteProtectionState: `DELETE_PROTECTION_${d.locked ? "ENABLED" : "DISABLED"}`,
        })),
      };
    if (path.endsWith("/locations/-/backups")) return { backups: s.backups };
    if (path.endsWith("databases:restore")) {
      if (s.restoreError) return { status: 403, message: s.restoreError };
      s.dbs[body.databaseId] = { data: s.copy, locked: s.locked };
      return op(false);
    }
    if (path.includes("/operations/")) {
      if (s.failGets-- > 0) return { status: 503, message: "try again" };
      return op(--s.polls <= 0);
    }
    if (/:run(Aggregation)?Query$/.test(path)) return query(path, body);
    const id = path.split("/").pop().split("?")[0];
    if (method === "PATCH") s.dbs[id].locked = false;
    if (method === "DELETE") {
      if (s.dbs[id].locked) return { status: 400, message: "delete protection is on" };
      delete s.dbs[id];
    }
    return {};
  }

  s.tokens = 0;
  s.api = firestoreApi({
    accessToken: () => `token-${++s.tokens}`,
    http: (url, init) => {
      const path = url.replace("https://firestore.googleapis.com/v1/", "");
      const body = init.body && JSON.parse(init.body);
      s.calls.push({ method: init.method, path, body, auth: init.headers.authorization });
      if (s.down) return Promise.reject(new TypeError("fetch failed"));
      s.down = s.downAfter?.test(path) ?? false;
      if (s.calls.length === s.expireTokenAt)
        return Promise.resolve(Response.json({ error: { message: "expired" } }, { status: 401 }));
      const a = answer(init.method, path, body);
      return Promise.resolve(
        a.status
          ? Response.json({ error: { message: a.message } }, { status: a.status })
          : Response.json(a),
      );
    },
  });
  return s;
}

function terminal(answers, interactive = true) {
  const io = { interactive, lines: [], asked: [], time: 0 };
  io.log = (l) => io.lines.push(l);
  io.ask = (q) => {
    io.asked.push(q);
    return Promise.resolve(answers.shift() ?? "");
  };
  io.now = () => io.time;
  io.sleep = (ms) => {
    io.time += ms;
    return Promise.resolve();
  };
  io.text = () => io.lines.join("\n");
  return io;
}

const rehearse = async (s, answers = ["yes", "yes"]) => {
  const io = terminal(answers);
  const code = await run({ api: s.api, io, target: TARGET });
  return { io, code };
};
/** Every request that changes something, as `METHOD path`. */
const writes = (s) =>
  s.calls
    .filter((c) => c.method !== "GET" && !/:run(Aggregation)?Query$/.test(c.path))
    .map((c) => `${c.method} ${c.path}`);

describe("restore rehearsal", () => {
  it("GivenABackup_WhenRehearsed_ThenRestoresTheNewestReportsAgainstLiveAndDeletes", async () => {
    const s = firestore();
    const { io, code } = await rehearse(s);
    expect(code).toBe(0);
    expect(s.calls.find((c) => c.path.endsWith(":restore")).body).toEqual({
      databaseId: TARGET,
      backup: `${BASE}/locations/us-central1/backups/new`,
    });
    expect(io.text()).toContain("Schema version: 4 restored, 4 live");
    expect(io.text()).toContain("Projects: 2 restored, 2 live");
    expect(io.text()).toContain(
      "Tickets: 3 restored; live had 3 at the backup's time and has 4 now",
    );
    expect(io.text()).toContain("Result: the backup restores and matches live");
    expect(Object.keys(s.dbs)).toEqual([LIVE]);
  });

  it("GivenAFullRun_WhenRequestsAreListed_ThenNoneWritesToLive", async () => {
    const s = firestore({ locked: true });
    await rehearse(s);
    expect(writes(s)).toEqual([
      `POST ${BASE}/databases:restore`,
      `PATCH ${BASE}/databases/${TARGET}?updateMask=deleteProtectionState`,
      `DELETE ${BASE}/databases/${TARGET}`,
    ]);
    expect(s.dbs[LIVE].locked).toBe(true);
  });

  it("GivenARestoreMissingTickets_WhenCompared_ThenNamesTheProjectAndExits1", async () => {
    const s = firestore({ copy: { ai: [ticket(BEFORE)], web: [ticket(BEFORE)] } });
    const { io, code } = await rehearse(s);
    expect(code).toBe(1);
    expect(io.text()).toContain("Result: DIFFERENT");
    expect(io.text()).toContain("project ai: 1 tickets restored, 2 expected");
    expect(io.text()).not.toContain("project web");
  });

  it("GivenARestoreMissingAProject_WhenCompared_ThenSaysSo", async () => {
    const s = firestore({ copy: { ai: [ticket(BEFORE), ticket(BEFORE)] } });
    const { io, code } = await rehearse(s);
    expect(code).toBe(1);
    expect(io.text()).toContain("project web: 0 tickets restored, 1 expected");
  });

  it("GivenAnEmptyRestoreAndNoOlderTickets_WhenCompared_ThenNotAMatch", async () => {
    const s = firestore({ live: { ai: [ticket(AFTER)] }, copy: {} });
    const { io, code } = await rehearse(s);
    expect(code).toBe(1);
    expect(io.text()).toContain("no tickets restored");
  });

  it.each([
    [3, 0, "Schema version: 3 restored, 4 live"],
    [5, 1, "restored schema version is newer than live"],
  ])("GivenARestoredSchemaV%i_WhenCompared_ThenExits%i", async (v, exit, line) => {
    const s = firestore({
      live: { ai: [ticket(BEFORE)] },
      copy: { ai: [ticket(BEFORE, v)] },
    });
    const { io, code } = await rehearse(s);
    expect(code).toBe(exit);
    expect(io.text()).toContain(line);
  });

  it("GivenNoYesToRestore_WhenAsked_ThenNothingIsWritten", async () => {
    const s = firestore();
    const { io, code } = await rehearse(s, ["y"]);
    expect(code).toBe(1);
    expect(io.text()).toContain("0.500 GiB: restore $0.10, each day it stays under 1 cent");
    expect(writes(s)).toEqual([]);
  });

  it("GivenNoYesToDelete_WhenAsked_ThenKeepsItAndTheNextRunDeletesItFirst", async () => {
    const s = firestore();
    const first = await rehearse(s, ["yes", "no"]);
    expect(first.code).toBe(1);
    expect(Object.keys(s.dbs)).toContain(TARGET);
    const second = await rehearse(s, ["yes", "no"]);
    expect(second.io.asked[0]).toContain(`delete the temporary database ${TARGET}`);
    expect(Object.keys(s.dbs)).toEqual([LIVE]);
  });

  it("GivenALeftOverDatabase_WhenKept_ThenNoSecondOneIsMade", async () => {
    const s = firestore({ others: { "restore-rehearsal-old": { data: {} }, other: { data: {} } } });
    const { io, code } = await rehearse(s, ["no"]);
    expect(code).toBe(1);
    expect(io.asked).toHaveLength(1);
    expect(writes(s)).toEqual([]);
  });

  it("GivenTheRestoreFails_WhenItLeftADatabase_ThenSaysWhyAndOffersToDeleteIt", async () => {
    const s = firestore({ opError: "backup is corrupt" });
    const { io, code } = await rehearse(s);
    expect(code).toBe(1);
    expect(io.text()).toContain("backup is corrupt");
    expect(Object.keys(s.dbs)).toEqual([LIVE]);
  });

  it("GivenTheRestoreIsRefused_WhenNothingWasMade_ThenSaysWhyAndAsksNothingMore", async () => {
    const s = firestore({ restoreError: "permission denied" });
    const { io, code } = await rehearse(s);
    expect(code).toBe(1);
    expect(io.text()).toContain("permission denied");
    expect(io.asked).toHaveLength(1);
  });

  it("GivenProgressReadsFail_WhenTheyRecover_ThenTheRehearsalGoesOn", async () => {
    expect((await rehearse(firestore({ failGets: 3 }))).code).toBe(0);
    const stuck = await rehearse(firestore({ failGets: 10 }));
    expect(stuck.code).toBe(1);
    expect(stuck.io.text()).toContain("The rehearsal failed: GET");
  });

  it.each([
    ["TheRestoreStarts", /databases:restore$/],
    ["TheComparisonStarts", /:runQuery$/],
  ])("GivenTheNetworkDropsAfter%s_WhenItStaysDown_ThenNamesTheDatabase", async (_, downAfter) => {
    const s = firestore({ downAfter });
    const { io, code } = await rehearse(s);
    expect(code).toBe(1);
    expect(Object.keys(s.dbs)).toContain(TARGET);
    expect(io.text()).toContain("The rehearsal failed: fetch failed");
    expect(io.text()).toMatch(
      new RegExp(`temporary database ${TARGET}.*may still exist.*Run this command again to delete`),
    );
    expect(io.asked).toHaveLength(1);
  });

  it("GivenARestoreThatNeverEnds_WhenTwoHoursPass_ThenStopsWaiting", async () => {
    const { io, code } = await rehearse(firestore({ polls: Infinity }));
    expect(code).toBe(1);
    expect(io.text()).toContain("still running after");
  });

  it("GivenAnExpiredToken_WhenACallGets401_ThenANewTokenIsUsedOnce", async () => {
    const s = firestore({ expireTokenAt: 4 });
    expect((await rehearse(s)).code).toBe(0);
    expect(s.tokens).toBe(2);
    expect(s.calls[4]).toMatchObject({ path: s.calls[3].path, auth: "Bearer token-2" });
  });

  it("GivenNoTerminal_WhenRun_ThenThrowsBeforeAnyCall", async () => {
    const s = firestore();
    await expect(run({ api: s.api, io: terminal([], false), target: TARGET })).rejects.toThrow(
      "needs a terminal",
    );
    expect(s.calls).toEqual([]);
  });
});

describe("the live database guard", () => {
  it("GivenTheLiveDatabaseAsTarget_WhenRun_ThenRefusesBeforeAnyCall", async () => {
    const s = firestore();
    expect(() => parseArgs(["--target", LIVE])).toThrow("is the live database");
    await expect(run({ api: s.api, io: terminal(["yes"]), target: LIVE })).rejects.toThrow(
      "is the live database",
    );
    expect(s.calls).toEqual([]);
  });

  it.each(["default", "%28default%29", "", undefined, "restore-rehearsal-", "Restore-rehearsal-A"])(
    "GivenTheName%s_WhenChecked_ThenRefused",
    (id) => {
      expect(() => assertTemporary(id)).toThrow("isn't a rehearsal database name");
    },
  );

  it.each([
    ["DELETE", `${BASE}/databases/${LIVE}`],
    ["DELETE", `${BASE}/databases/${LIVE}?etag=1`],
    ["PATCH", `${BASE}/databases/${LIVE}?updateMask=deleteProtectionState`],
    ["POST", `${BASE}/databases:restore`, { databaseId: LIVE }],
    ["POST", `${BASE}/databases:restore`],
    ["POST", `${BASE}/databases/${LIVE}/documents:commit`, { writes: [] }],
    ["POST", `${BASE}/databases/${LIVE}/documents/projects`, {}],
    ["PATCH", `${BASE}/databases/${LIVE}/documents/projects/ai`, {}],
    ["DELETE", `${BASE}/databases/${LIVE}/documents/projects/ai`],
    ["POST", `${BASE}/databases/${LIVE}:importDocuments`, {}],
  ])("GivenAWrite_When%s%s_ThenRefused", (method, path, body) => {
    expect(() => assertAllowed(method, path, body)).toThrow();
  });
});

describe("the runbook's real restore", () => {
  const runbook = readFileSync(new URL("../docs/runbooks/ticket-core.md", import.meta.url), "utf8");
  const steps = runbook.split("### What a real restore adds")[1].split("\n## ")[0];

  it("GivenTheSteps_WhenRead_ThenEachHasItsCommandAndTheBackupIsChosenBeforeTheDelete", () => {
    expect(steps).toContain(`GCP_PROJECT_ID=${PROJECT}`);
    const commands = steps.split("\n").map((l) => l.trim());
    const order = [
      "gcloud run services update control-plane --region us-central1 --scaling 0",
      "gcloud firestore backups list",
      'BACKUP="',
      `gcloud firestore databases update --database="${LIVE}" --no-delete-protection`,
      `gcloud firestore databases delete --database="${LIVE}"`,
      `gcloud firestore databases restore --source-backup="$BACKUP" --destination-database="${LIVE}"`,
    ].map((start) => commands.findIndex((c) => c.startsWith(start)));
    expect(order).not.toContain(-1);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  it("GivenARestoreUndoesThePauseAndRevocations_WhenRead_ThenBothAreHandledInOrder", () => {
    expect(steps).toContain("The restore undoes this pause");
    const order = [
      "gh workflow disable agent-run.yml",
      "gcloud firestore databases restore",
      // `--collection-ids` is what keeps this from deleting every collection.
      'gcloud firestore bulk-delete --collection-ids=oauthGrants --database="(default)"',
      "billing.md#re-enable",
      "**Paused** before anything else",
      "gh workflow enable agent-run.yml",
    ].map((text) => steps.indexOf(text));
    expect(order).not.toContain(-1);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });
});

describe("parts", () => {
  it("GivenArguments_WhenParsed_ThenTheTargetOrAnError", () => {
    expect(parseArgs([])).toEqual({ target: null, help: false });
    expect(parseArgs(["--target", TARGET]).target).toBe(TARGET);
    expect(parseArgs(["-h"]).help).toBe(true);
    expect(() => parseArgs(["--target"])).toThrow("unknown argument");
  });

  it("GivenATime_WhenNamed_ThenAValidTemporaryName", () => {
    const id = defaultTarget(Date.UTC(2026, 11, 31, 9, 5, 7));
    expect(id).toBe("restore-rehearsal-20261231090507");
    expect(() => assertTemporary(id)).not.toThrow();
  });

  it("GivenBackups_WhenPicked_ThenOnlyAFinishedOneOfTheLiveDatabase", async () => {
    const pick = (backups, unreachable) =>
      newestBackup(() => Promise.resolve({ backups, unreachable }));
    const other = { database: `${BASE}/databases/${TARGET}` };
    const newest = await pick([
      backup("a", OLD),
      backup("b", SNAPSHOT, { state: "CREATING" }),
      backup("c", SNAPSHOT, other),
    ]);
    expect(newest.name).toMatch(/\/a$/);
    await expect(pick([])).rejects.toThrow("no finished backup");
    await expect(pick(undefined, ["us-central1"])).rejects.toThrow("couldn't list the backups");
  });

  it("GivenGcloud_WhenAskedForAToken_ThenTheTokenOrWhatToFix", () => {
    expect(gcloudToken(() => ({ status: 0, stdout: "abc\n" }))).toBe("abc");
    expect(() => gcloudToken(() => ({ status: 1, stdout: "" }))).toThrow("gcloud auth login");
    expect(() => gcloudToken(() => ({ error: new Error("ENOENT") }))).toThrow("on PATH");
  });

  it("GivenNoReportedSize_WhenPriced_ThenTheRates", () => {
    expect(costText(undefined)).toContain("$0.20 per GiB");
  });
});
