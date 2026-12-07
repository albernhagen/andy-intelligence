import { inflateRawSync } from "node:zlib";
import {
  DependencyAlertSeverity,
  HostDependencyAlert,
  type ImageScanListing,
} from "@andy/contracts";

/**
 * Main's image scan findings (AI-618): the default branch's `security-scans` run uploads
 * `image-scan-packages` (`platform/actions/image-scan/compare.mjs` `packageList`), whose
 * `image-packages.json` lists the image's fixable high/critical findings. The control plane
 * reads the newest one from a default-branch run of this repo (never a fork's or a PR's) and
 * shows them in Needs-you beside Dependabot's alerts. Its text is the scanner's: shown, never
 * obeyed; only plain names and versions reach a bump ticket (R-AI-518).
 */

/** The artifact and the file in it the image scan uploads. */
export const IMAGE_SCAN_ARTIFACT = "image-scan-packages";
export const IMAGE_SCAN_FILE = "image-packages.json";
/** Caps (ADR-0028): zip and file bytes read, findings kept. */
export const IMAGE_SCAN_ZIP_MAX = 5 * 1024 * 1024;
export const IMAGE_SCAN_FILE_MAX = 10 * 1024 * 1024;
export const IMAGE_SCAN_FINDINGS_MAX = 200;
/** Artifact list pages (100 each) read to find the default branch's newest list. */
export const IMAGE_SCAN_PAGES = 3;

type Artifact = {
  id?: unknown;
  expired?: unknown;
  size_in_bytes?: unknown;
  created_at?: unknown;
  workflow_run?: {
    id?: unknown;
    head_branch?: unknown;
    repository_id?: unknown;
    head_repository_id?: unknown;
  } | null;
};

export type PickedArtifact = { id: number; runId: number; createdAt: string | null; size: number };

/**
 * The newest unexpired list from a run on the default branch of the repo itself; null when none.
 * A PR's or fork's run never counts, so a PR can't put findings (or hide them) in Needs-you.
 */
export function pickImageScanArtifact(
  artifacts: readonly unknown[],
  defaultBranch: string,
): PickedArtifact | null {
  const picked = artifacts.flatMap((raw) => {
    const a = raw as Artifact;
    const run = a.workflow_run;
    if (a.expired !== false || !run || run.head_branch !== defaultBranch) return [];
    if (typeof run.repository_id !== "number" || run.head_repository_id !== run.repository_id)
      return [];
    if (typeof a.id !== "number" || typeof run.id !== "number") return [];
    const createdAt = typeof a.created_at === "string" ? a.created_at : null;
    const size = typeof a.size_in_bytes === "number" ? a.size_in_bytes : 0;
    return [{ id: a.id, runId: run.id, createdAt, size }];
  });
  picked.sort((x, y) => (y.createdAt ?? "").localeCompare(x.createdAt ?? "") || y.id - x.id);
  return picked[0] ?? null;
}

/**
 * One file from a zip archive (stored or deflated), from its central directory; null when the
 * archive is malformed, lacks the file, or the file is over `maxBytes` (inflate stops there).
 */
export function readZipEntry(zip: Uint8Array, name: string, maxBytes: number): string | null {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  let end = -1;
  for (let i = zip.length - 22; i >= Math.max(0, zip.length - 22 - 0xffff); i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      end = i;
      break;
    }
  }
  if (end < 0) return null;
  const count = view.getUint16(end + 10, true);
  let at = view.getUint32(end + 16, true);
  for (let n = 0; n < count && at + 46 <= zip.length; n++) {
    if (view.getUint32(at, true) !== 0x02014b50) return null;
    const method = view.getUint16(at + 10, true);
    const compressed = view.getUint32(at + 20, true);
    const size = view.getUint32(at + 24, true);
    const nameLen = view.getUint16(at + 28, true);
    const extraLen = view.getUint16(at + 30, true);
    const commentLen = view.getUint16(at + 32, true);
    const local = view.getUint32(at + 42, true);
    const entry = new TextDecoder().decode(zip.subarray(at + 46, at + 46 + nameLen));
    at += 46 + nameLen + extraLen + commentLen;
    if (entry !== name) continue;
    if (size > maxBytes || local + 30 > zip.length) return null;
    if (view.getUint32(local, true) !== 0x04034b50) return null;
    const start = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
    if (start + compressed > zip.length) return null;
    const data = zip.subarray(start, start + compressed);
    try {
      if (method === 0) return new TextDecoder().decode(data);
      if (method === 8)
        return new TextDecoder().decode(inflateRawSync(data, { maxOutputLength: maxBytes }));
    } catch {
      return null;
    }
    return null;
  }
  return null;
}

const str = (v: unknown, max: number): string | null =>
  typeof v === "string" && v !== "" ? v.slice(0, max) : null;

/**
 * The version that fixes it for this install: Trivy may list several ("1.1.1w, 3.0.12"), one
 * per release line; the lowest one at or above the installed version, else the highest.
 */
export function fixFor(installed: string, fixed: string): string | null {
  const parts = (s: string) => s.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const cmp = (a: string, b: string) => {
    const [x, y] = [parts(a), parts(b)];
    for (let i = 0; i < Math.max(x.length, y.length); i++) {
      const d = (x[i] ?? 0) - (y[i] ?? 0);
      if (d !== 0) return Math.sign(d);
    }
    return 0;
  };
  const options = fixed
    .split(/,\s*/)
    .map((v) => v.trim())
    .filter(Boolean)
    .sort(cmp);
  return options.find((v) => cmp(v, installed) >= 0) ?? options.at(-1) ?? null;
}

/**
 * The list's findings as alerts (`source: "image-scan"`); `none` when the list has no
 * `findings` (written before AI-618). A finding that doesn't parse is left out.
 */
export function toImageScanListing(
  text: string,
  runUrl: string,
  scannedAt: string | null,
): ImageScanListing {
  let list: { findings?: unknown } | null;
  try {
    list = JSON.parse(text) as { findings?: unknown } | null;
  } catch {
    return { status: "none" };
  }
  if (!Array.isArray(list?.findings)) return { status: "none" };
  const alerts = list.findings.slice(0, IMAGE_SCAN_FINDINGS_MAX).flatMap((raw, i) => {
    const f = raw as Record<string, unknown>;
    const severity = DependencyAlertSeverity.safeParse(
      typeof f.severity === "string" ? f.severity.toLowerCase() : undefined,
    );
    const id = str(f.id, 100);
    const installed = str(f.installed, 100) ?? "";
    const fixed = str(f.fixed, 300);
    const parsed = HostDependencyAlert.safeParse({
      number: i + 1,
      url: runUrl,
      severity: severity.success ? severity.data : undefined,
      packageName: str(f.name, 300),
      ecosystem: str(f.type, 50) ?? "",
      manifestPath: installed ? `installed ${installed}` : null,
      advisoryId: id ?? "",
      cveId: id?.startsWith("CVE-") ? id : null,
      summary: str(f.title, 500) ?? "",
      patchedVersion: fixed ? (fixFor(installed, fixed)?.slice(0, 100) ?? null) : null,
      source: "image-scan",
    });
    return parsed.success ? [parsed.data] : [];
  });
  return { status: "ok", alerts, runUrl, scannedAt };
}
