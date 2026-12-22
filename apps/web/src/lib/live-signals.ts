import { getFirebaseAuth } from "./auth";
import type { LiveSignalSource, SignalVersions } from "./live";
import type { Scope } from "./scope";

/**
 * Change signals from Firestore (AI-842, ADR-0363): `liveSignals/{projectId}` holds a version
 * that moves with every change to the project, readable by the uids in its `readers`. One
 * project in scope: that one document. All projects: the signals listing the user as a reader,
 * which today is every project they can read.
 *
 * `firebase/firestore` is imported here on first use, so it loads in its own chunk, not the main
 * bundle. Only server snapshots count: a cached one before the first is skipped (a reconnect may
 * replay the cache), and one after it is reported as `lost` (offline), since only the server can
 * vouch that nothing changed. No server snapshot within `CONNECT_TIMEOUT_MS` of subscribing (a
 * blocked or hanging connection) is reported as `lost` too, so the views fall back to 5 s polling.
 */
export const CONNECT_TIMEOUT_MS = 5_000;

export const firestoreSignals: LiveSignalSource = {
  listen(scope, { versions, lost }) {
    let stopped = false;
    let unsubscribe: (() => void) | null = null;
    void subscribe(scope, versions, lost)
      .then((off) => {
        if (stopped) off();
        else unsubscribe = off;
      })
      .catch((error: unknown) => {
        if (!stopped) lost(error);
      });
    return () => {
      stopped = true;
      unsubscribe?.();
    };
  },
};

async function subscribe(
  scope: Scope,
  versions: (v: SignalVersions) => void,
  lost: (error: unknown) => void,
): Promise<() => void> {
  const [auth, fs] = await Promise.all([getFirebaseAuth(), import("firebase/firestore")]);
  const uid = auth.currentUser?.uid;
  if (!uid) throw new Error("not signed in");
  const db = fs.getFirestore(auth.app);
  const options = { includeMetadataChanges: true };
  const version = (data: { version?: unknown } | undefined) =>
    typeof data?.version === "number" ? data.version : 0;
  let reached = false;
  let timer: ReturnType<typeof setTimeout> | undefined = setTimeout(() => {
    timer = undefined;
    lost(new Error("no server snapshot"));
  }, CONNECT_TIMEOUT_MS);
  const clearTimer = () => {
    clearTimeout(timer);
    timer = undefined;
  };
  /** True for a server snapshot; reports going offline once each time it was online. */
  const fromServer = (snap: { metadata: { fromCache: boolean } }) => {
    if (!snap.metadata.fromCache) {
      clearTimer();
      return (reached = true);
    }
    if (reached) lost(new Error("offline"));
    reached = false;
    return false;
  };
  const onError = (error: unknown) => {
    clearTimer();
    lost(error);
  };
  const withTimer = (off: () => void) => () => {
    clearTimer();
    off();
  };

  if (scope.kind === "project") {
    const off = fs.onSnapshot(
      fs.doc(db, "liveSignals", scope.projectId),
      options,
      (snap) => {
        if (fromServer(snap)) versions(new Map([[scope.projectId, version(snap.data())]]));
      },
      onError,
    );
    return withTimer(off);
  }
  const off = fs.onSnapshot(
    fs.query(fs.collection(db, "liveSignals"), fs.where("readers", "array-contains", uid)),
    options,
    (snap) => {
      if (fromServer(snap)) versions(new Map(snap.docs.map((d) => [d.id, version(d.data())])));
    },
    onError,
  );
  return withTimer(off);
}
