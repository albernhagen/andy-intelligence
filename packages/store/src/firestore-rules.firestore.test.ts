import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import { createFirestore } from "./firestore";

/**
 * The Firestore rules (`packages/store/firestore.rules`, ADR-0363) as a browser meets them:
 * REST calls to the emulator with an emulator ID token (unsigned, which only the emulator
 * accepts). Runs only against the emulator: `pnpm test:firestore` (ADR-0048).
 */
const PROJECT = "demo-andy-intelligence";
const RULES = readFileSync(new URL("../firestore.rules", import.meta.url), "utf8");
const host = process.env.FIRESTORE_EMULATOR_HOST;

function idToken(uid: string): string {
  const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  return `${b64({ alg: "none", typ: "JWT" })}.${b64({
    iss: `https://securetoken.google.com/${PROJECT}`,
    aud: PROJECT,
    iat: now,
    exp: now + 3600,
    auth_time: now,
    sub: uid,
    user_id: uid,
    firebase: { sign_in_provider: "google.com", identities: {} },
  })}.`;
}

async function call(method: string, path: string, uid: string | null, body?: object) {
  const res = await fetch(
    `http://${host}/v1/projects/${PROJECT}/databases/(default)/documents/${path}`,
    {
      method,
      headers: {
        "content-type": "application/json",
        ...(uid ? { authorization: `Bearer ${idToken(uid)}` } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    },
  );
  return res.status;
}

/** The web's All-projects listener query (AI-842): signals whose readers contain `reader`. */
async function queryReaders(uid: string | null, reader: string) {
  const res = await fetch(
    `http://${host}/v1/projects/${PROJECT}/databases/(default)/documents:runQuery`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(uid ? { authorization: `Bearer ${idToken(uid)}` } : {}),
      },
      body: JSON.stringify({
        structuredQuery: {
          from: [{ collectionId: "liveSignals" }],
          where: {
            fieldFilter: {
              field: { fieldPath: "readers" },
              op: "ARRAY_CONTAINS",
              value: { stringValue: reader },
            },
          },
        },
      }),
    },
  );
  const rows = res.ok ? ((await res.json()) as { document?: { name: string } }[]) : [];
  return { status: res.status, names: rows.flatMap((r) => (r.document ? [r.document.name] : [])) };
}

const doc = { fields: { version: { integerValue: "9" }, readers: { arrayValue: {} } } };

if (host) {
  describe("Firestore rules: browser access", () => {
    beforeAll(async () => {
      const res = await fetch(`http://${host}/emulator/v1/projects/${PROJECT}:securityRules`, {
        method: "PUT",
        body: JSON.stringify({ rules: { files: [{ name: "firestore.rules", content: RULES }] } }),
      });
      expect(res.ok).toBe(true);
      // The server writes past the rules (admin access), as the API does with IAM.
      const db = createFirestore(PROJECT);
      await db.doc("liveSignals/rulesai").set({ version: 3, readers: ["reader1"] });
      await db.doc("projectVersions/rulesai").set({ version: 3, readers: ["reader1"] });
    });

    it("GivenAUidInReaders_WhenItReadsTheSignal_ThenAllowed", async () => {
      expect(await call("GET", "liveSignals/rulesai", "reader1")).toBe(200);
    });

    it("GivenAUidNotInReaders_WhenItReadsTheSignal_ThenDenied", async () => {
      expect(await call("GET", "liveSignals/rulesai", "stranger")).toBe(403);
    });

    it("GivenNoSignIn_WhenTheSignalIsRead_ThenDenied", async () => {
      expect(await call("GET", "liveSignals/rulesai", null)).toBe(403);
    });

    it("GivenAReader_WhenItListsTheSignalsListingItself_ThenAllowed", async () => {
      const { status, names } = await queryReaders("reader1", "reader1");
      expect(status).toBe(200);
      expect(names.some((n) => n.endsWith("/liveSignals/rulesai"))).toBe(true);
    });

    it("GivenAUid_WhenItListsSignalsListingSomeoneElse_ThenDenied", async () => {
      expect((await queryReaders("stranger", "reader1")).status).toBe(403);
      expect((await queryReaders(null, "reader1")).status).toBe(403);
    });

    it("GivenAReader_WhenItWritesTheSignal_ThenDenied", async () => {
      expect(await call("PATCH", "liveSignals/rulesai", "reader1", doc)).toBe(403);
      expect(await call("DELETE", "liveSignals/rulesai", "reader1")).toBe(403);
      expect(await call("POST", "liveSignals?documentId=new1", "reader1", doc)).toBe(403);
    });

    it("GivenAReader_WhenItReadsAnyOtherCollection_ThenDenied", async () => {
      // Same fields as a signal, so only the path decides.
      expect(await call("GET", "projectVersions/rulesai", "reader1")).toBe(403);
      expect(await call("GET", "liveSignalReaders/all", "reader1")).toBe(403);
      expect(await call("PATCH", "projects/rulesai", "reader1", doc)).toBe(403);
    });
  });
} else {
  describe("Firestore rules: browser access", () => {
    it.skip("needs the emulator: pnpm test:firestore", () => {});
  });
}
