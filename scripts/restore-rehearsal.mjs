// AI-1514: rehearses a restore of the control plane's Firestore, for Andy's Mac. It restores the
// newest daily backup into a separate, temporary database, compares it with the live one (schema
// version, projects, tickets), prints the result and deletes the temporary database on a typed yes.
// Runbook: docs/runbooks/ticket-core.md, "Restore from a backup".
//
//   node scripts/restore-rehearsal.mjs [--target restore-rehearsal-<name>]
//
// It never writes to the live database: every request passes assertAllowed, which lets through
// reads, and writes only to a database whose name starts with restore-rehearsal-. One temporary
// database at a time: a run that finds one left over deletes it first, or stops.
//
// It calls the Firestore REST API with your gcloud login's token, which is never printed.
/* global console, fetch */
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { realIo } from "../platform/baseline/onboard.mjs";

/** The control plane's project, the default of infra/control-plane's `project_id`. */
export const PROJECT = "andy-intelligence-512400";
/** The one database the app uses (packages/store createFirestore). */
export const LIVE = "(default)";
const PREFIX = "restore-rehearsal-";
/** Firestore allows 4 to 63 characters, ending in a letter or digit. */
const TEMPORARY = /^restore-rehearsal-[a-z0-9-]{0,44}[a-z0-9]$/;

/** List prices in us-central1. A named database has no free tier. */
const RESTORE_USD_PER_GIB = 0.2;
const STORAGE_USD_PER_GIB_DAY = 0.15 / 30;

const POLL_MS = 30_000;
const RESTORE_LIMIT_MS = 2 * 60 * 60_000;
const DELETE_LIMIT_MS = 10 * 60_000;
/** Failed progress reads in a row before giving up: a laptop that slept recovers within these. */
const MAX_READ_FAILURES = 10;

const USAGE = `Usage: node scripts/restore-rehearsal.mjs [--target ${PREFIX}<name>]
Restores the newest backup of the control plane's database into a temporary one, compares the two,
prints the result and deletes the temporary one when you type yes. The live database is only read.
Needs gcloud, signed in as the project's owner (gcloud auth login).
  --target   the temporary database's name (default: ${PREFIX}<date>-<time>)`;

/** Throws unless `id` names a database this command may create and delete. */
export function assertTemporary(id) {
  if (id === LIVE)
    throw new Error(`${LIVE} is the live database; a rehearsal never restores into or deletes it`);
  if (!TEMPORARY.test(id))
    throw new Error(
      `${id} isn't a rehearsal database name: use ${PREFIX}<name>, lowercase letters, digits and hyphens`,
    );
}

/** Throws unless the request is a read, or writes only to a temporary database. */
export function assertAllowed(method, path, body) {
  if (method === "GET") return;
  if (method === "POST" && /\/documents(\/[^:]*)?:run(Aggregation)?Query$/.test(path)) return;
  if (method === "POST" && path === `projects/${PROJECT}/databases:restore`)
    return assertTemporary(body?.databaseId);
  const database = /^projects\/[^/]+\/databases\/([^/?]+)(\?.*)?$/.exec(path)?.[1];
  if ((method === "DELETE" || method === "PATCH") && database) return assertTemporary(database);
  throw new Error(`refused ${method} ${path}: a rehearsal only writes to its temporary database`);
}

/** The prefix and the UTC time to the second, so each run's name is new to the project. */
export const defaultTarget = (ms) =>
  PREFIX + new Date(ms).toISOString().replace(/\D/g, "").slice(0, 14);

export function parseArgs(argv) {
  const o = { target: null, help: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "-h" || argv[i] === "--help") o.help = true;
    else if (argv[i] === "--target" && argv[i + 1]) o.target = argv[++i];
    else throw new Error(`unknown argument ${argv[i]}\n${USAGE}`);
  }
  if (o.target !== null) assertTemporary(o.target);
  return o;
}

/** The Firestore REST API (admin and queries) as `api(method, path, body)`; throws on an error. */
export function firestoreApi({ http, accessToken }) {
  let token = accessToken();
  const send = (method, path, body) =>
    http(`https://firestore.googleapis.com/v1/${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "x-goog-user-project": PROJECT,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  return async (method, path, body) => {
    assertAllowed(method, path, body);
    let res = await send(method, path, body);
    // A token lasts up to an hour and a restore can take longer.
    if (res.status === 401) {
      token = accessToken();
      res = await send(method, path, body);
    }
    const data = await res.json().catch(() => null);
    if (!res.ok)
      throw new Error(`${method} ${path}: HTTP ${res.status} ${data?.error?.message ?? ""}`.trim());
    return data;
  };
}

/** The signed-in gcloud account's access token; `spawn` is spawnSync, faked in tests. */
export function gcloudToken(spawn) {
  const r = spawn("gcloud", ["auth", "print-access-token"], { encoding: "utf8" });
  if (r.error) throw new Error(`gcloud: ${r.error.message}; is it installed and on PATH?`);
  if (r.status !== 0) throw new Error("gcloud has no usable login; run gcloud auth login");
  return r.stdout.trim();
}

const lastPart = (name) => name.split("/").pop();

/** The newest finished backup of the live database. */
export async function newestBackup(api) {
  const { backups = [], unreachable = [] } = await api(
    "GET",
    `projects/${PROJECT}/locations/-/backups`,
  );
  if (unreachable.length)
    throw new Error(`Firestore couldn't list the backups in ${unreachable.join(", ")}; try later`);
  const [newest] = backups
    .filter((b) => b.state === "READY" && lastPart(b.database) === LIVE)
    .sort((a, b) => Date.parse(b.snapshotTime) - Date.parse(a.snapshotTime));
  if (!newest) throw new Error(`there is no finished backup of ${LIVE} to restore`);
  return newest;
}

/** What the restore and a day of the temporary database cost, in words. */
export function costText(sizeBytes) {
  if (sizeBytes === undefined)
    return `size not reported; a restore is $${RESTORE_USD_PER_GIB.toFixed(2)} per GiB, a day of storage half a cent per GiB`;
  const gib = Number(sizeBytes) / 2 ** 30;
  const usd = (n) => (n < 0.01 ? "under 1 cent" : `$${n.toFixed(2)}`);
  return `${gib.toFixed(3)} GiB: restore ${usd(gib * RESTORE_USD_PER_GIB)}, each day it stays ${usd(gib * STORAGE_USD_PER_GIB_DAY)}`;
}

const documents = (database) => `projects/${PROJECT}/databases/${database}/documents`;
const projectPath = (database, id) => `${documents(database)}/projects/${encodeURIComponent(id)}`;

async function projectIds(api, database) {
  // One document per project, and projects are added by hand, so no limit is needed.
  const rows = await api("POST", `${documents(database)}:runQuery`, {
    structuredQuery: {
      from: [{ collectionId: "projects" }],
      select: { fields: [{ fieldPath: "__name__" }] },
    },
  });
  return rows.filter((r) => r.document).map((r) => lastPart(r.document.name));
}

/** A project's ticket count; with `createdBy`, only the tickets created by then. */
async function ticketCount(api, database, projectId, createdBy) {
  const where = createdBy && {
    fieldFilter: {
      field: { fieldPath: "createdAt" },
      op: "LESS_THAN_OR_EQUAL",
      value: { stringValue: createdBy },
    },
  };
  const [row] = await api("POST", `${projectPath(database, projectId)}:runAggregationQuery`, {
    structuredAggregationQuery: {
      structuredQuery: { from: [{ collectionId: "tickets" }], ...(where && { where }) },
      aggregations: [{ alias: "n", count: {} }],
    },
  });
  return Number(row.result.aggregateFields.n.integerValue);
}

/** The highest schema version (`_v`) among a project's tickets; 0 when none carries one. */
async function schemaVersion(api, database, projectId) {
  const [row] = await api("POST", `${projectPath(database, projectId)}:runQuery`, {
    structuredQuery: {
      from: [{ collectionId: "tickets" }],
      select: { fields: [{ fieldPath: "_v" }] },
      orderBy: [{ field: { fieldPath: "_v" }, direction: "DESCENDING" }],
      limit: 1,
    },
  });
  return Number(row?.document?.fields._v.integerValue ?? 0);
}

/**
 * Compares the restored database with live. Live moved on since the backup, so each project's
 * restored tickets must equal the live ones created by the backup's time (tickets are cancelled,
 * never deleted). `problems` is empty when they do and the schema version isn't newer than live's.
 */
export async function compare(api, target, snapshotTime) {
  const createdBy = new Date(snapshotTime).toISOString(); // how the app writes createdAt
  const restored = { version: 0, projects: await projectIds(api, target), tickets: 0 };
  const live = { version: 0, projects: await projectIds(api, LIVE), tickets: 0, atBackup: 0 };
  const problems = [];
  for (const id of new Set([...live.projects, ...restored.projects])) {
    const got = await ticketCount(api, target, id);
    const want = await ticketCount(api, LIVE, id, createdBy);
    restored.tickets += got;
    live.atBackup += want;
    live.tickets += await ticketCount(api, LIVE, id);
    restored.version = Math.max(restored.version, await schemaVersion(api, target, id));
    live.version = Math.max(live.version, await schemaVersion(api, LIVE, id));
    if (got !== want) problems.push(`project ${id}: ${got} tickets restored, ${want} expected`);
  }
  if (restored.tickets === 0) problems.push("no tickets restored");
  if (restored.version > live.version) problems.push("restored schema version is newer than live");
  return { restored, live, problems };
}

function printResult(io, { backup, target, minutes, result }) {
  const { restored, live, problems } = result;
  io.log(
    [
      "",
      "Restore rehearsal result (paste this on the ticket)",
      `Backup taken: ${backup.snapshotTime}`,
      `Cost: ${costText(backup.stats?.sizeBytes)}`,
      `Restored into: ${target}, in ${minutes} min`,
      `Schema version: ${restored.version} restored, ${live.version} live`,
      `Projects: ${restored.projects.length} restored, ${live.projects.length} live`,
      `Tickets: ${restored.tickets} restored; live had ${live.atBackup} at the backup's time and has ${live.tickets} now`,
      problems.length
        ? `Result: DIFFERENT\n${problems.map((p) => `- ${p}`).join("\n")}`
        : "Result: the backup restores and matches live",
      "",
    ].join("\n"),
  );
}

const saidYes = async (io, question) => (await io.ask(question)).trim().toLowerCase() === "yes";

/** Starts the restore and waits for it; returns how many minutes it took. */
async function restore({ api, io }, backup, target) {
  const started = io.now();
  let op = await api("POST", `projects/${PROJECT}/databases:restore`, {
    databaseId: target,
    backup: backup.name,
  });
  const minutes = () => Math.round((io.now() - started) / 60_000);
  let failures = 0;
  while (!op.done) {
    if (io.now() - started > RESTORE_LIMIT_MS)
      throw new Error(`the restore into ${target} is still running after ${minutes()} min`);
    await io.sleep(POLL_MS);
    try {
      op = await api("GET", op.name);
      failures = 0;
      io.log(`Restoring into ${target}: ${minutes()} min`);
    } catch (e) {
      if (++failures >= MAX_READ_FAILURES) throw e;
      io.log(`Couldn't read the restore's progress, trying again: ${e.message}`);
    }
  }
  if (op.error) throw new Error(`the restore failed: ${op.error.message}`);
  return minutes();
}

async function databases(api) {
  const { databases: all = [] } = await api("GET", `projects/${PROJECT}/databases`);
  return all.map((d) => ({
    id: lastPart(d.name),
    locked: d.deleteProtectionState === "DELETE_PROTECTION_ENABLED",
  }));
}

/** Waits until `test` holds for the database's entry in the list (undefined once it's gone). */
async function waitForDatabase({ api, io }, id, test) {
  const started = io.now();
  while (!test((await databases(api)).find((d) => d.id === id))) {
    if (io.now() - started > DELETE_LIMIT_MS) throw new Error("Firestore hasn't finished it yet");
    await io.sleep(5000);
  }
}

/** Asks, then deletes the temporary database; false when Andy didn't type yes. */
async function offerDelete(ctx, id) {
  const { api, io } = ctx;
  if (!(await saidYes(io, `Type yes to delete the temporary database ${id}: `))) {
    io.log(`Kept ${id}. It costs storage each day; run this command again to delete it.`);
    return false;
  }
  const path = `projects/${PROJECT}/databases/${id}`;
  try {
    // Live has delete protection on; a restored copy may come with it.
    if ((await databases(api)).find((d) => d.id === id)?.locked) {
      await api("PATCH", `${path}?updateMask=deleteProtectionState`, {
        deleteProtectionState: "DELETE_PROTECTION_DISABLED",
      });
      await waitForDatabase(ctx, id, (d) => !d?.locked);
    }
    await api("DELETE", path);
    await waitForDatabase(ctx, id, (d) => !d);
  } catch (e) {
    throw new Error(`couldn't delete ${id}: ${e.message}. Run this command again to delete it.`, {
      cause: e,
    });
  }
  io.log(`Deleted ${id}.`);
  return true;
}

/** The whole rehearsal; returns the exit code (0: matched and deleted, 1: anything else). */
export async function run({ api, io, target }) {
  assertTemporary(target);
  if (!io.interactive) throw new Error("this command asks before it acts, so it needs a terminal");
  const ctx = { api, io };
  for (const { id } of (await databases(api)).filter((d) => d.id.startsWith(PREFIX))) {
    io.log(`An earlier rehearsal left ${id} behind.`);
    if (!(await offerDelete(ctx, id))) return 1;
  }
  const backup = await newestBackup(api);
  io.log(
    [
      `This restores the backup taken ${backup.snapshotTime} into a new database, ${target}.`,
      `Cost: ${costText(backup.stats?.sizeBytes)}.`,
      `The live database ${LIVE} is only read.`,
    ].join("\n"),
  );
  if (!(await saidYes(io, "Type yes to restore it: "))) {
    io.log("Nothing restored.");
    return 1;
  }
  let matched = false;
  try {
    const minutes = await restore(ctx, backup, target);
    const result = await compare(api, target, backup.snapshotTime);
    printResult(io, { backup, target, minutes, result });
    matched = result.problems.length === 0;
  } catch (e) {
    io.log(`The rehearsal failed: ${e.message}`);
    let left;
    try {
      left = await databases(api);
    } catch (listError) {
      io.log(
        `Couldn't check for the temporary database ${target}: ${listError.message}. It may still exist, as a full copy of the data that costs storage each day. Run this command again to delete it.`,
      );
      return 1;
    }
    // A restore that never started leaves nothing to delete.
    if (!left.some((d) => d.id === target)) return 1;
  }
  return (await offerDelete(ctx, target)) && matched ? 0 : 1;
}

async function main(argv) {
  const o = parseArgs(argv);
  if (o.help) {
    console.log(USAGE);
    return 0;
  }
  const io = realIo();
  const api = firestoreApi({ http: fetch, accessToken: () => gcloudToken(spawnSync) });
  return run({ api, io, target: o.target ?? defaultTarget(io.now()) });
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => (process.exitCode = code),
    (e) => {
      console.error(e.message);
      process.exitCode = 2;
    },
  );
}
