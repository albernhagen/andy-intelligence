import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Snap = {
  metadata: { fromCache: boolean };
  data?: () => unknown;
  docs?: { id: string; data: () => unknown }[];
};
type Listener = {
  target: unknown;
  options: unknown;
  next: (snap: Snap) => void;
  error: (e: unknown) => void;
  off: ReturnType<typeof vi.fn>;
};

const fake: { uid: string | null; listeners: Listener[] } = vi.hoisted(() => ({
  uid: "u1",
  listeners: [],
}));

vi.mock("./auth", () => ({
  getFirebaseAuth: () =>
    Promise.resolve({ app: "app", currentUser: fake.uid ? { uid: fake.uid } : null }),
}));

vi.mock("firebase/firestore", () => ({
  getFirestore: (app: unknown) => ({ app }),
  doc: (_db: unknown, ...path: string[]) => ({ doc: path.join("/") }),
  collection: (_db: unknown, name: string) => ({ collection: name }),
  where: (field: string, op: string, value: unknown) => ({ field, op, value }),
  query: (c: unknown, ...constraints: unknown[]) => ({ ...(c as object), constraints }),
  onSnapshot: (
    target: unknown,
    options: unknown,
    next: (snap: Snap) => void,
    error: (e: unknown) => void,
  ) => {
    const off = vi.fn();
    fake.listeners.push({ target, options, next, error, off });
    return off;
  },
}));

const { CONNECT_TIMEOUT_MS, firestoreSignals } = await import("./live-signals");

const server = (extra: Omit<Snap, "metadata">): Snap => ({
  metadata: { fromCache: false },
  ...extra,
});
const cached = (extra: Omit<Snap, "metadata">): Snap => ({
  metadata: { fromCache: true },
  ...extra,
});

function listen(scope: Parameters<typeof firestoreSignals.listen>[0]) {
  const versions = vi.fn();
  const lost = vi.fn();
  const stop = firestoreSignals.listen(scope, { versions, lost });
  return { versions, lost, stop };
}

/** Lets the lazy import and the auth promise settle. */
const settle = () => vi.advanceTimersByTimeAsync(0);

describe("firestoreSignals (AI-842)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    fake.uid = "u1";
    fake.listeners.length = 0;
  });
  afterEach(() => vi.useRealTimers());

  it("GivenAProjectScope_WhenServerSnapshotsArrive_ThenReportsThatProjectsVersion", async () => {
    const { versions, lost, stop } = listen({ kind: "project", projectId: "ai" });
    await settle();
    const l = fake.listeners[0]!;
    expect(l.target).toEqual({ doc: "liveSignals/ai" });
    expect(l.options).toEqual({ includeMetadataChanges: true });

    l.next(server({ data: () => ({ version: 4 }) }));
    l.next(server({ data: () => undefined }));
    expect(versions.mock.calls.map(([v]) => [...(v as Map<string, number>)])).toEqual([
      [["ai", 4]],
      [["ai", 0]],
    ]);
    expect(lost).not.toHaveBeenCalled();
    stop();
    expect(l.off).toHaveBeenCalledTimes(1);
  });

  it("GivenAllProjects_WhenAServerSnapshotArrives_ThenQueriesTheSignalsListingTheUser", async () => {
    const { versions, stop } = listen({ kind: "all" });
    await settle();
    const l = fake.listeners[0]!;
    expect(l.target).toEqual({
      collection: "liveSignals",
      constraints: [{ field: "readers", op: "array-contains", value: "u1" }],
    });
    l.next(
      server({
        docs: [
          { id: "ai", data: () => ({ version: 2 }) },
          { id: "web", data: () => ({ version: "x" }) },
        ],
      }),
    );
    expect([...(versions.mock.calls[0]![0] as Map<string, number>)]).toEqual([
      ["ai", 2],
      ["web", 0],
    ]);
    stop();
  });

  it("GivenACachedSnapshot_WhenItComesFirst_ThenSkippedAndWhenAfterTheServer_ThenLost", async () => {
    const { versions, lost, stop } = listen({ kind: "project", projectId: "ai" });
    await settle();
    const l = fake.listeners[0]!;
    l.next(cached({ data: () => ({ version: 1 }) }));
    expect(versions).not.toHaveBeenCalled();
    expect(lost).not.toHaveBeenCalled();

    l.next(server({ data: () => ({ version: 1 }) }));
    l.next(cached({ data: () => ({ version: 1 }) }));
    l.next(cached({ data: () => ({ version: 1 }) }));
    expect(versions).toHaveBeenCalledTimes(1);
    expect(lost).toHaveBeenCalledTimes(1);
    stop();
  });

  it("GivenNoServerSnapshot_WhenTheTimeoutPasses_ThenLost", async () => {
    const { lost, stop } = listen({ kind: "all" });
    await settle();
    fake.listeners[0]!.next(cached({ docs: [] }));
    await vi.advanceTimersByTimeAsync(CONNECT_TIMEOUT_MS - 1);
    expect(lost).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(lost).toHaveBeenCalledTimes(1);
    stop();
  });

  it("GivenAServerSnapshotInTime_WhenTheTimeoutPasses_ThenNotLost", async () => {
    const { lost, stop } = listen({ kind: "project", projectId: "ai" });
    await settle();
    fake.listeners[0]!.next(server({ data: () => ({ version: 1 }) }));
    await vi.advanceTimersByTimeAsync(CONNECT_TIMEOUT_MS * 2);
    expect(lost).not.toHaveBeenCalled();
    stop();
  });

  it("GivenAListenerError_WhenReported_ThenLostOnceAndNoTimeoutAfter", async () => {
    const { lost, stop } = listen({ kind: "project", projectId: "ai" });
    await settle();
    const denied = new Error("permission-denied");
    fake.listeners[0]!.error(denied);
    await vi.advanceTimersByTimeAsync(CONNECT_TIMEOUT_MS * 2);
    expect(lost).toHaveBeenCalledTimes(1);
    expect(lost).toHaveBeenCalledWith(denied);
    stop();
  });

  it("GivenNoSignedInUser_WhenListening_ThenLost", async () => {
    fake.uid = null;
    const { lost, stop } = listen({ kind: "all" });
    await settle();
    expect(fake.listeners).toHaveLength(0);
    expect(lost).toHaveBeenCalledTimes(1);
    stop();
  });

  it("GivenStoppedBeforeConnecting_WhenTheListenerOpens_ThenItClosesAtOnceAndNeverReports", async () => {
    const { lost, stop } = listen({ kind: "project", projectId: "ai" });
    stop();
    await settle();
    expect(fake.listeners[0]!.off).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(CONNECT_TIMEOUT_MS * 2);
    expect(lost).not.toHaveBeenCalled();
  });

  it("GivenStoppedBeforeSignInFails_WhenItFails_ThenNotReported", async () => {
    fake.uid = null;
    const { lost, stop } = listen({ kind: "all" });
    stop();
    await settle();
    expect(lost).not.toHaveBeenCalled();
  });
});
