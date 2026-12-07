// Image scan fails a PR only for what it adds (AI-617): platform/actions/image-scan/compare.mjs.
import { describe, expect, it } from "vitest";
import {
  LIST_VERSION,
  LIST_FINDINGS_MAX,
  findings,
  packageKeys,
  packageList,
  parseMainList,
  pickMode,
  secrets,
  summary,
  verdict,
} from "./compare.mjs";

// Shapes as Trivy 0.76 writes them (`--format json --list-all-pkgs`).
const deb = (name, version, distro = "debian-12.15") => ({
  ID: `${name}@${version}`,
  Name: name,
  Version: version,
  Identifier: {
    PURL: `pkg:deb/debian/${name}@${encodeURIComponent(version)}?arch=amd64&distro=${distro}`,
  },
});
const vuln = (
  id,
  name,
  version,
  { severity = "HIGH", fixed = "9.9", distro = "debian-12.15" } = {},
) => ({
  VulnerabilityID: id,
  PkgID: `${name}@${version}`,
  PkgName: name,
  InstalledVersion: version,
  FixedVersion: fixed,
  Severity: severity,
  Title: `${id} title`,
  PkgIdentifier: {
    PURL: `pkg:deb/debian/${name}@${encodeURIComponent(version)}?arch=amd64&distro=${distro}`,
  },
});
const report = (packages, vulns, distro) => ({
  Results: [
    {
      Target: `image (${distro ?? "debian 12.15"})`,
      Type: "debian",
      Packages: packages,
      Vulnerabilities: vulns,
    },
  ],
});
const mainList = (r) =>
  parseMainList(JSON.stringify({ version: LIST_VERSION, packages: packageKeys(r) }));

describe("image scan compare", () => {
  const main = report([deb("libpam-modules", "1.5.2-6+deb12u2"), deb("libc6", "2.36-9")], []);

  it("GivenAFindingInAPackageMainLacks_WhenPrChecked_ThenItFailsNamingIt", () => {
    const pr = report(
      [deb("libpam-modules", "1.5.2-6+deb12u2"), deb("openssl", "3.0.1")],
      [vuln("CVE-1", "openssl", "3.0.1"), vuln("CVE-2", "libpam-modules", "1.5.2-6+deb12u2")],
    );
    const v = verdict(findings(pr), mainList(main), "pr");
    expect(v.fail).toBe(true);
    expect(v.added.map((f) => f.id)).toEqual(["CVE-1"]);
    expect(v.inherited.map((f) => f.id)).toEqual(["CVE-2"]);
    expect(summary(v, "pr")).toContain("CVE-1 (HIGH) in openssl@3.0.1, fixed in 9.9");
  });

  it("GivenOnlyFindingsMainAlsoHas_WhenPrChecked_ThenItPassesListingThem", () => {
    const pr = report(main.Results[0].Packages, [
      vuln("CVE-2", "libpam-modules", "1.5.2-6+deb12u2"),
    ]);
    const v = verdict(findings(pr), mainList(main), "pr");
    expect(v.fail).toBe(false);
    expect(v.inherited).toHaveLength(1);
    expect(summary(v, "pr")).toContain("Already on the default branch");
  });

  it("GivenADifferentDistroPatch_WhenPrChecked_ThenTheSamePackageVersionStillMatches", () => {
    const pr = report([], [vuln("CVE-2", "libc6", "2.36-9", { distro: "debian-12.16" })]);
    expect(verdict(findings(pr), mainList(main), "pr").fail).toBe(false);
  });

  it("GivenNoReadableMainList_WhenPrChecked_ThenEveryFindingFails", () => {
    const pr = report([], [vuln("CVE-2", "libc6", "2.36-9")]);
    for (const list of [
      null,
      parseMainList("not json"),
      parseMainList('{"version":0,"packages":[]}'),
    ]) {
      const v = verdict(findings(pr), list, "pr");
      expect(v.fail).toBe(true);
      expect(v.compared).toBe(false);
    }
    expect(summary(verdict(findings(pr), null, "pr"), "pr")).toContain("couldn't be read");
  });

  it("GivenFindingsOnTheDefaultBranch_WhenReported_ThenItPasses", () => {
    const r = report([], [vuln("CVE-1", "openssl", "3.0.1", { severity: "CRITICAL" })]);
    const v = verdict(findings(r), null, "report");
    expect(v.fail).toBe(false);
    expect(summary(v, "report")).toContain(
      "1 fixable high/critical finding(s) on the default branch",
    );
  });

  it("GivenAllMode_WhenChecked_ThenAnyFindingFails", () => {
    const r = report([], [vuln("CVE-1", "openssl", "3.0.1")]);
    expect(verdict(findings(r), mainList(main), "all").fail).toBe(true);
  });

  it("GivenUnfixedLowOrRepeatedFindings_WhenRead_ThenOnlyFixableSevereOnesCountOnce", () => {
    const r = report(
      [],
      [
        vuln("CVE-1", "a", "1"),
        vuln("CVE-1", "a", "1"),
        vuln("CVE-2", "b", "1", { fixed: "" }),
        vuln("CVE-3", "c", "1", { severity: "MEDIUM" }),
      ],
    );
    expect(findings(r).map((f) => f.id)).toEqual(["CVE-1"]);
  });

  it("GivenMainsReport_WhenListWritten_ThenItCarriesFindingsForNeedsYouAndStillParses", () => {
    const r = report([deb("openssl", "3.0.1")], [vuln("CVE-1", "openssl", "3.0.1")]);
    const list = packageList(r);
    expect(list.findings).toEqual([
      {
        id: "CVE-1",
        severity: "HIGH",
        name: "openssl",
        installed: "3.0.1",
        fixed: "9.9",
        type: "debian",
        title: "CVE-1 title",
      },
    ]);
    expect(parseMainList(JSON.stringify(list))).toEqual(new Set(packageKeys(r)));
  });

  it("GivenManyFindings_WhenListWritten_ThenItKeepsAtMostTheCap", () => {
    const many = Array.from({ length: LIST_FINDINGS_MAX + 5 }, (_, i) =>
      vuln(`CVE-${i}`, "a", "1"),
    );
    many.push(vuln("CVE-late", "b", "1", { severity: "CRITICAL" }));
    const kept = packageList(report([], many)).findings;
    expect(kept).toHaveLength(LIST_FINDINGS_MAX);
    expect(kept[0].id).toBe("CVE-late");
  });

  it("GivenAListWithNonStringEntries_WhenParsed_ThenItIsRejected", () => {
    expect(parseMainList(JSON.stringify({ version: LIST_VERSION, packages: [1] }))).toBeNull();
  });

  it("GivenASevereSecretInTheImage_WhenCheckedInAnyMode_ThenItFails", () => {
    const r = {
      Results: [
        {
          Target: "/app/.env",
          Class: "secret",
          Secrets: [
            {
              RuleID: "aws-access-key-id",
              Severity: "CRITICAL",
              Title: "AWS Access Key ID",
              StartLine: 3,
            },
            { RuleID: "low-thing", Severity: "LOW", Title: "low" },
          ],
        },
      ],
    };
    const leaked = secrets(r);
    expect(leaked.map((x) => x.id)).toEqual(["aws-access-key-id"]);
    for (const mode of ["pr", "report", "all"]) {
      const v = verdict(findings(r), mainList(main), mode, leaked);
      expect(v.fail).toBe(true);
      expect(summary(v, mode)).toContain("aws-access-key-id (CRITICAL) secret in /app/.env:3");
    }
  });

  it.each([
    [{ compare: "true", event: "pull_request", isDefault: "false" }, "pr"],
    [{ compare: "true", event: "push", isDefault: "true" }, "report"],
    [{ compare: "true", event: "schedule", isDefault: "false" }, "report"],
    [{ compare: "true", event: "workflow_dispatch", isDefault: "true" }, "report"],
    [{ compare: "true", event: "workflow_dispatch", isDefault: "false" }, "all"],
    [{ compare: "true", event: "merge_group", isDefault: "false" }, "all"],
    [{ compare: "false", event: "pull_request", isDefault: "false" }, "all"],
    [{ compare: undefined, event: "push", isDefault: "true" }, "all"],
  ])("GivenRun %o_WhenModePicked_ThenItIs %s", (run, mode) => {
    expect(pickMode(run)).toBe(mode);
  });
});
