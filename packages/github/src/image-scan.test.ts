import { generateKeyPairSync } from "node:crypto";
import { deflateRawSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import { GitHubCodeHost } from "./code-host";
import {
  IMAGE_SCAN_FINDINGS_MAX,
  fixFor,
  pickImageScanArtifact,
  readZipEntry,
  toImageScanListing,
} from "./image-scan";

/** AI-618: main's image scan findings, read from its `image-scan-packages` artifact. */

/** A one-file zip as upload-artifact writes it (deflated; CRC not checked by the reader). */
function zipOf(name: string, text: string, method: 0 | 8 = 8): Uint8Array {
  const raw = Buffer.from(text);
  const data = method === 8 ? deflateRawSync(raw) : raw;
  const n = Buffer.from(name);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(method, 8);
  local.writeUInt32LE(data.length, 18);
  local.writeUInt32LE(raw.length, 22);
  local.writeUInt16LE(n.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(method, 10);
  central.writeUInt32LE(data.length, 20);
  central.writeUInt32LE(raw.length, 24);
  central.writeUInt16LE(n.length, 28);
  central.writeUInt32LE(0, 42);
  const cdStart = local.length + n.length + data.length;
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length + n.length, 12);
  end.writeUInt32LE(cdStart, 16);
  return new Uint8Array(Buffer.concat([local, n, data, central, n, end]));
}

const artifact = (over: Record<string, unknown> = {}, run: Record<string, unknown> = {}) => ({
  id: 5,
  expired: false,
  size_in_bytes: 900,
  created_at: "2026-12-07T10:00:00Z",
  workflow_run: { id: 77, head_branch: "main", repository_id: 1, head_repository_id: 1, ...run },
  ...over,
});

describe("image scan findings", () => {
  it("GivenArtifacts_WhenPicked_ThenOnlyTheNewestUnexpiredMainRunOfTheRepoItselfCounts", () => {
    const picked = pickImageScanArtifact(
      [
        artifact({ id: 1, created_at: "2026-12-01T00:00:00Z" }),
        artifact({ id: 2, created_at: "2026-12-08T00:00:00Z" }, { head_branch: "feature" }),
        artifact({ id: 3, created_at: "2026-12-08T00:00:00Z" }, { head_repository_id: 2 }),
        artifact({ id: 4, created_at: "2026-12-08T00:00:00Z", expired: true }),
        artifact({ id: 6, created_at: "2026-12-06T00:00:00Z" }, { id: 88 }),
      ],
      "main",
    );
    expect(picked).toEqual({ id: 6, runId: 88, createdAt: "2026-12-06T00:00:00Z", size: 900 });
    expect(pickImageScanArtifact([artifact({}, { head_branch: "dev" })], "main")).toBeNull();
  });

  it("GivenAZip_WhenItsFileIsRead_ThenStoredAndDeflatedWorkAndOversizeOrMissingIsNull", () => {
    expect(readZipEntry(zipOf("a.json", '{"x":1}'), "a.json", 100)).toBe('{"x":1}');
    expect(readZipEntry(zipOf("a.json", '{"x":1}', 0), "a.json", 100)).toBe('{"x":1}');
    expect(readZipEntry(zipOf("a.json", "x".repeat(500)), "a.json", 100)).toBeNull();
    expect(readZipEntry(zipOf("b.json", "{}"), "a.json", 100)).toBeNull();
    expect(readZipEntry(new Uint8Array([1, 2, 3]), "a.json", 100)).toBeNull();
  });

  it("GivenSeveralFixVersions_WhenPicked_ThenTheLowestAtOrAboveTheInstalledOne", () => {
    expect(fixFor("3.0.11", "1.1.1w, 3.0.12, 3.1.4")).toBe("3.0.12");
    expect(fixFor("9.0", "1.1, 3.0")).toBe("3.0");
    expect(fixFor("1.0", "1.2")).toBe("1.2");
  });

  it("GivenMainsList_WhenMapped_ThenFindingsBecomeImageAlertsAndBadOnesAreLeftOut", () => {
    const run = "https://github.com/o/r/actions/runs/77";
    const text = JSON.stringify({
      version: 1,
      packages: [],
      findings: [
        {
          id: "CVE-2026-1",
          severity: "CRITICAL",
          name: "openssl",
          installed: "3.0.11",
          fixed: "3.0.12, 3.1.4",
          type: "debian",
          title: "flaw",
        },
        { id: "CVE-2", severity: "LOW?", name: "x", installed: "1", fixed: "2", type: "debian" },
      ],
    });
    const listing = toImageScanListing(text, run, "2026-12-07T10:00:00Z");
    expect(listing).toEqual({
      status: "ok",
      runUrl: run,
      scannedAt: "2026-12-07T10:00:00Z",
      alerts: [
        {
          number: 1,
          url: run,
          severity: "critical",
          packageName: "openssl",
          ecosystem: "debian",
          manifestPath: "installed 3.0.11",
          advisoryId: "CVE-2026-1",
          cveId: "CVE-2026-1",
          summary: "flaw",
          patchedVersion: "3.0.12",
          source: "image-scan",
        },
      ],
    });
  });

  it("GivenAListFromBeforeAI618OrNotJson_WhenMapped_ThenNone", () => {
    expect(toImageScanListing('{"version":1,"packages":[]}', "https://x.test", null)).toEqual({
      status: "none",
    });
    expect(toImageScanListing("nope", "https://x.test", null)).toEqual({ status: "none" });
  });

  it("GivenMoreFindingsThanTheCap_WhenMapped_ThenAtMostTheCapIsKept", () => {
    const f = { id: "CVE-1", severity: "HIGH", name: "a", installed: "1", fixed: "2", type: "x" };
    const text = JSON.stringify({ findings: Array.from({ length: 250 }, () => f) });
    const listing = toImageScanListing(text, "https://x.test", null);
    expect(listing.status === "ok" && listing.alerts.length).toBe(IMAGE_SCAN_FINDINGS_MAX);
  });
});

const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs1", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("listImageScanFindings", () => {
  const R = "/repos/albernhagen/andy-intelligence";
  const list = JSON.stringify({
    version: 1,
    packages: [],
    findings: [
      {
        id: "CVE-1",
        severity: "HIGH",
        name: "openssl",
        installed: "3.0.1",
        fixed: "3.0.2",
        type: "debian",
        title: "t",
      },
    ],
  });
  const routes = (over: Record<string, () => Response> = {}): Record<string, () => Response> => ({
    [`GET ${R}/installation`]: () =>
      json(200, { id: 42, permissions: { contents: "write", metadata: "read" } }),
    "POST /app/installations/42/access_tokens": () =>
      json(201, { token: "ghs_test", expires_at: "2099-01-01T00:00:00Z", permissions: {} }),
    [`GET ${R}`]: () =>
      json(200, {
        full_name: "albernhagen/andy-intelligence",
        default_branch: "main",
        private: false,
        html_url: "https://github.com/albernhagen/andy-intelligence",
      }),
    [`GET ${R}/actions/artifacts`]: () => json(200, { artifacts: [artifact()] }),
    [`GET ${R}/actions/artifacts/5/zip`]: () =>
      new Response(zipOf("image-packages.json", list), {
        status: 200,
        headers: { "content-type": "application/zip" },
      }),
    ...over,
  });
  const fake = (r: Record<string, () => Response>) =>
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
      );
      const route = r[`${init?.method ?? "GET"} ${decodeURIComponent(url.pathname)}`];
      return route ? route() : json(500, { message: `unexpected ${url.pathname}` });
    });
  const host = (fetch: typeof globalThis.fetch) =>
    new GitHubCodeHost({ appId: "1", slug: "andy-intelligence", privateKey }, fetch);

  it("GivenMainsList_WhenRead_ThenFindingsComeBackAndAnUnchangedArtifactIsntDownloadedAgain", async () => {
    const fetch = fake(routes());
    const h = host(fetch);
    const listing = await h.listImageScanFindings("albernhagen/andy-intelligence");
    expect(listing).toMatchObject({
      status: "ok",
      runUrl: "https://github.com/albernhagen/andy-intelligence/actions/runs/77",
      alerts: [{ packageName: "openssl", patchedVersion: "3.0.2", source: "image-scan" }],
    });
    await h.listImageScanFindings("albernhagen/andy-intelligence");
    const zips = fetch.mock.calls.filter(([u]) =>
      (typeof u === "string" ? u : u instanceof URL ? u.href : u.url).endsWith("/zip"),
    );
    expect(zips).toHaveLength(1);
  });

  it("GivenAFullPageOfOtherRunsArtifacts_WhenRead_ThenTheNextPageFindsMains", async () => {
    const other = Array.from({ length: 100 }, (_, i) =>
      artifact({ id: 1000 + i, created_at: "2026-12-08T00:00:00Z" }, { head_repository_id: 2 }),
    );
    const fetch = fake(routes());
    const pages = fake(
      routes({
        [`GET ${R}/actions/artifacts`]: () => json(200, { artifacts: other }),
      }),
    );
    // Page 1: 100 fork artifacts; page 2: main's.
    let call = 0;
    const paged = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
      );
      if (url.pathname.endsWith("/actions/artifacts")) {
        call++;
        return url.searchParams.get("page") === "2" ? fetch(input, init) : pages(input, init);
      }
      return fetch(input, init);
    });
    const listing = await host(paged).listImageScanFindings("albernhagen/andy-intelligence");
    expect(listing).toMatchObject({ status: "ok" });
    expect(call).toBe(2);
  });

  it("GivenAForbiddenRead_WhenRead_ThenNoPermission", async () => {
    const fetch = fake(
      routes({
        [`GET ${R}/actions/artifacts`]: () =>
          json(403, { message: "Resource not accessible by integration" }),
      }),
    );
    expect(await host(fetch).listImageScanFindings("albernhagen/andy-intelligence")).toEqual({
      status: "no_permission",
    });
  });

  it("GivenNoListFromMain_WhenRead_ThenNone", async () => {
    const fetch = fake(
      routes({ [`GET ${R}/actions/artifacts`]: () => json(200, { artifacts: [] }) }),
    );
    expect(await host(fetch).listImageScanFindings("albernhagen/andy-intelligence")).toEqual({
      status: "none",
    });
  });
});
