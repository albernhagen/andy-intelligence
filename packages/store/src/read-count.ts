import { Firestore, Query, Transaction } from "@google-cloud/firestore";

/**
 * Counts every document Firestore bills as read, at the SDK (AI-710). The store-level meter
 * (AI-315) counted only the listed read methods of listed stores, so reads inside transactions,
 * the OAuth grants, the webhook's event log and connection, and unlisted stores went uncounted:
 * Firestore billed about 6,000 reads an hour more than the log showed. Patching the SDK's few
 * public read calls counts them all, whichever store makes them.
 *
 * Patched once per process, at the calls that don't call each other: `Firestore.getAll` (which
 * `DocumentReference.get` uses), `Query.get` (collections too), an aggregate query's `get`, and a
 * transaction's `get` and `getAll` (which read through the SDK's internals, not those calls).
 */

/**
 * Receives each read's billed documents and the collection read (its id, e.g. `tickets`; `?`
 * when the SDK object has none), so the log can say where a big read went (AI-875).
 */
export type ReadSink = (docs: number, collection: string) => void;

let sink: ReadSink | null = null;
let patched = false;

/** Firestore bills one read per 1,000 index entries an aggregation (count) matches, at least one. */
export const AGGREGATE_ENTRIES_PER_READ = 1000;

/**
 * Documents a read result bills: one per document of a `getAll` (a missing one too), one per
 * document of a query (an empty one still bills one), one for a single document, and one per
 * 1,000 entries an aggregation counted.
 */
export function billedReads(result: unknown): number {
  if (Array.isArray(result)) return Math.max(1, result.length);
  if (result && typeof result === "object") {
    const r = result as { docs?: unknown; size?: unknown; data?: unknown; exists?: unknown };
    if (Array.isArray(r.docs)) return Math.max(1, r.docs.length);
    if (typeof r.exists !== "boolean" && typeof r.data === "function") {
      const data = (r.data as () => unknown).call(result) as { count?: unknown } | undefined;
      const count = typeof data?.count === "number" ? data.count : 0;
      return Math.max(1, Math.ceil(count / AGGREGATE_ENTRIES_PER_READ));
    }
  }
  return 1;
}

/** The collection id of a document reference or query, else `?`. Reads SDK internals defensively. */
function collectionOfOne(target: unknown): string {
  if (!target || typeof target !== "object") return "?";
  const t = target as {
    parent?: { id?: unknown };
    _queryOptions?: { collectionId?: unknown };
    _query?: { _queryOptions?: { collectionId?: unknown } };
  };
  const id = t._queryOptions?.collectionId ?? t._query?._queryOptions?.collectionId ?? t.parent?.id;
  return typeof id === "string" && id ? id : "?";
}

/** A query's own collection; for `getAll` and a transaction's reads, the first argument's. */
export function collectionOf(self: unknown, args: readonly unknown[]): string {
  const own = collectionOfOne(self);
  return own !== "?" ? own : collectionOfOne(args[0]);
}

function wrap(proto: object, method: string): void {
  const original = Reflect.get(proto, method) as unknown;
  if (typeof original !== "function") return;
  const fn = original as (...args: unknown[]) => Promise<unknown>;
  Reflect.set(proto, method, function (this: unknown, ...args: unknown[]) {
    return fn.apply(this, args).then((result) => {
      sink?.(billedReads(result), collectionOf(this, args));
      return result;
    });
  });
}

/**
 * Sends every Firestore read in this process to `onReads` (replacing any earlier sink). `db` is
 * any Firestore instance: it reaches the aggregate query's class, which the SDK doesn't export.
 */
export function countFirestoreReads(db: Firestore, onReads: ReadSink): void {
  sink = onReads;
  if (patched) return;
  patched = true;
  wrap(Firestore.prototype, "getAll");
  wrap(Query.prototype, "get");
  wrap(Object.getPrototypeOf(db.collection("_").count()) as object, "get");
  wrap(Transaction.prototype, "get");
  wrap(Transaction.prototype, "getAll");
}

/** Stops sending reads (tests); the patches stay and pass reads through. */
export function stopCountingFirestoreReads(): void {
  sink = null;
}
