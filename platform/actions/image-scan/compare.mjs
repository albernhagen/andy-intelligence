#!/usr/bin/env node
// Image scan on a PR fails only for what the PR adds (AI-617). Reads Trivy's JSON report
// (`--format json --list-all-pkgs`) and compares its fixable high/critical findings with the
// packages in the default branch's image: a finding in a package (same name and version) main's
// image also has is main's, reported as a notice; anything else fails the check.
//
//   node compare.mjs packages <report.json> <out.json>   write the image's package list and findings
//   node compare.mjs mode                                print the mode for this run (env below)
//   node compare.mjs check <report.json> <main.json|-> <mode>
//     mode: pr (fail only on new; no main list → fail on all), report (never fail), all (fail on all)
//   A high/critical secret Trivy finds in the image fails in every mode, never compared with main.
//   Writes GitHub annotations and a step summary; exit 1 when the check fails.
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const SEVERE = new Set(["HIGH", "CRITICAL"]);
/** Format version of the package list main's run uploads. */
export const LIST_VERSION = 1;

/** A package URL without qualifiers: `?distro=debian-12.15` changes with every base-image patch. */
function purlKey(purl) {
  return typeof purl === "string" && purl ? `purl|${purl.split(/[?#]/)[0]}` : null;
}

/** Every key a package is known by: its package URL and its type, name and version. */
function keysOf(type, id, purl) {
  return [purlKey(purl), id ? `${type}|${id}` : null].filter((k) => k !== null);
}

/** Every package key in a Trivy report (needs `--list-all-pkgs`). */
export function packageKeys(report) {
  const keys = new Set();
  for (const result of report?.Results ?? []) {
    for (const p of result.Packages ?? []) {
      const id = p.ID ?? (p.Name && p.Version ? `${p.Name}@${p.Version}` : null);
      for (const k of keysOf(result.Type ?? "", id, p.Identifier?.PURL)) keys.add(k);
    }
  }
  return [...keys].sort();
}

/** The report's fixable high and critical findings, one per vulnerability and package. */
export function findings(report) {
  const out = [];
  const seen = new Set();
  for (const result of report?.Results ?? []) {
    for (const v of result.Vulnerabilities ?? []) {
      if (!SEVERE.has(v.Severity) || !v.FixedVersion) continue;
      const pkg = `${v.PkgName}@${v.InstalledVersion}`;
      const dedupe = `${v.VulnerabilityID}|${result.Type}|${pkg}`;
      if (seen.has(dedupe)) continue;
      seen.add(dedupe);
      out.push({
        id: v.VulnerabilityID,
        severity: v.Severity,
        pkg,
        name: v.PkgName ?? "",
        installed: v.InstalledVersion ?? "",
        type: result.Type ?? "",
        fixed: v.FixedVersion,
        title: v.Title ?? "",
        target: result.Target ?? "",
        keys: keysOf(result.Type ?? "", v.PkgID ?? pkg, v.PkgIdentifier?.PURL),
      });
    }
  }
  return out;
}

/** Most findings main's list carries for Needs-you (AI-618); the control plane caps it too. */
export const LIST_FINDINGS_MAX = 200;

/**
 * The list main's run uploads (artifact `image-scan-packages`): its package keys, for PRs to
 * compare with (AI-617), and its fixable high/critical findings, for Needs-you (AI-618).
 */
export function packageList(report) {
  // Critical first, so the cap drops high findings before critical ones.
  const rank = (f) => (f.severity === "CRITICAL" ? 0 : 1);
  const found = findings(report)
    .sort((a, b) => rank(a) - rank(b))
    .slice(0, LIST_FINDINGS_MAX)
    .map((f) => ({
      id: f.id,
      severity: f.severity,
      name: f.name,
      installed: f.installed,
      fixed: f.fixed,
      type: f.type,
      title: String(f.title).slice(0, 300),
    }));
  return { version: LIST_VERSION, packages: packageKeys(report), findings: found };
}

/** High and critical secrets Trivy found in the image (its default image scanners: vuln, secret). */
export function secrets(report) {
  const out = [];
  for (const result of report?.Results ?? []) {
    for (const x of result.Secrets ?? []) {
      if (!SEVERE.has(x.Severity)) continue;
      out.push({
        id: x.RuleID ?? "secret",
        severity: x.Severity,
        where: `${result.Target ?? ""}${x.StartLine ? `:${x.StartLine}` : ""}`,
        title: x.Title ?? x.Category ?? "",
      });
    }
  }
  return out;
}

/**
 * The run's mode (AI-617): compare on → a pull_request compares with main (`pr`), the default
 * branch reports and passes (`report`); anything else, and compare off, fails on every finding.
 */
export function pickMode({ compare, event, isDefault }) {
  if (compare !== "true") return "all";
  if (event === "pull_request") return "pr";
  if (event === "schedule" || isDefault === "true") return "report";
  return "all";
}

/** Main's package list, or null when it is missing or not one this script wrote. */
export function parseMainList(text) {
  try {
    const list = JSON.parse(text);
    if (list?.version !== LIST_VERSION || !Array.isArray(list.packages)) return null;
    if (!list.packages.every((k) => typeof k === "string")) return null;
    return new Set(list.packages);
  } catch {
    return null;
  }
}

/**
 * Splits findings into new (fail) and inherited (main's image has the same package). Without a
 * main list every finding counts as new, as before AI-617.
 */
export function split(found, mainKeys) {
  if (!mainKeys) return { added: found, inherited: [] };
  const added = [];
  const inherited = [];
  for (const f of found) (f.keys.some((k) => mainKeys.has(k)) ? inherited : added).push(f);
  return { added, inherited };
}

/** The check's verdict and what it prints, for a mode. */
export function verdict(found, mainKeys, mode, leaked = []) {
  const fail = (failing) => failing.length + leaked.length > 0;
  if (mode === "report")
    return { fail: fail([]), leaked, added: [], inherited: found, compared: false };
  if (mode === "all")
    return { fail: fail(found), leaked, added: found, inherited: [], compared: false };
  const { added, inherited } = split(found, mainKeys);
  return { fail: fail(added), leaked, added, inherited, compared: mainKeys !== null };
}

const secretLine = (x) => `${x.id} (${x.severity}) secret in ${x.where}: ${x.title}`;
const line = (f) => `${f.id} (${f.severity}) in ${f.pkg}, fixed in ${f.fixed}: ${f.title}`;
// Workflow commands end at a newline; keep a title from a report on one line.
const clean = (s) =>
  String(s)
    .replace(/[\r\n]+/g, " ")
    .replace(/%/g, "%25");

/** The step summary: what failed, what main already has. */
export function summary(v, mode) {
  const rows = [];
  rows.push("### Container image scan (Trivy)");
  if (mode === "report") {
    rows.push(
      v.inherited.length
        ? `${v.inherited.length} fixable high/critical finding(s) on the default branch. Reported, never failed here (AI-617): fix with a base-image or dependency bump.`
        : "No fixable high/critical findings.",
    );
  } else if (mode === "pr" && !v.compared) {
    rows.push(
      "The default branch's package list couldn't be read, so every finding fails, as before AI-617.",
    );
  }
  if (v.leaked?.length) {
    rows.push("", `**Secrets in the image, always fail (${v.leaked.length}):**`);
    for (const x of v.leaked) rows.push(`- ${secretLine(x)}`);
  }
  if (v.added.length) {
    rows.push("", `**Fails the check (${v.added.length}):**`);
    for (const f of v.added) rows.push(`- ${line(f)}`);
  }
  if (v.inherited.length && mode !== "report") {
    rows.push("", `**Already on the default branch, not this PR's (${v.inherited.length}):**`);
  }
  if (v.inherited.length) for (const f of v.inherited) rows.push(`- ${line(f)}`);
  if (!v.added.length && !v.inherited.length && mode !== "report")
    rows.push("No fixable high/critical findings.");
  return rows.join("\n");
}

function main(argv) {
  const [cmd, reportPath, arg2, mode] = argv;
  if (cmd === "mode") {
    const env = process.env;
    console.log(pickMode({ compare: env.COMPARE, event: env.EVENT, isDefault: env.IS_DEFAULT }));
    return 0;
  }
  const report = JSON.parse(readFileSync(reportPath, "utf8"));
  if (cmd === "packages") {
    writeFileSync(arg2, JSON.stringify(packageList(report)));
    return 0;
  }
  if (cmd !== "check" || !["pr", "report", "all"].includes(mode)) {
    console.error(
      "usage: compare.mjs packages <report> <out> | check <report> <main|-> <pr|report|all>",
    );
    return 2;
  }
  let mainKeys = null;
  if (arg2 && arg2 !== "-") {
    try {
      mainKeys = parseMainList(readFileSync(arg2, "utf8"));
    } catch {
      mainKeys = null;
    }
  }
  const v = verdict(findings(report), mainKeys, mode, secrets(report));
  for (const x of v.leaked) console.log(`::error title=image-scan secret::${clean(secretLine(x))}`);
  for (const f of v.added)
    console.log(`::error title=image-scan ${clean(f.id)}::${clean(line(f))}`);
  const level = mode === "report" ? "warning" : "notice";
  for (const f of v.inherited)
    console.log(`::${level} title=image-scan ${clean(f.id)}::${clean(line(f))}`);
  if (process.env.GITHUB_STEP_SUMMARY)
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary(v, mode)}\n`);
  return v.fail ? 1 : 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href)
  process.exit(main(process.argv.slice(2)));
