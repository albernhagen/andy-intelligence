/* global Response, URL */
import { describe, expect, it } from "vitest";
import { GoModulePath } from "../packages/contracts/src/entities/packages-go.ts";
import { reviewedPackages } from "../packages/domain/src/gate-manifest.ts";
import { reviewedGoModules } from "../packages/domain/src/packages-review.ts";
import { evaluate } from "./review-gate.mjs";
import {
  goModulesMarker,
  goReport,
  isGoVersion,
  isModulePath,
  newGoModules,
  reviewGo,
} from "./review-go-modules.mjs";
import { MAX_LOOKUPS } from "./review-lookup.mjs";

const NOW = Date.parse("2026-12-31T00:00:00Z");
const HASH = `h1:${"a".repeat(43)}=`;
const goMod = (...lines) => `module x\n\ngo 1.24\n\nrequire (\n\t${lines.join("\n\t")}\n)\n`;
const goSum = (id, hash = HASH) => {
  const [module, version] = id.split("@");
  return `${module} ${version} ${hash}\n${module} ${version}/go.mod ${hash}\n`;
};
const side = (files) => ({
  paths: new Set(Object.keys(files)),
  links: new Set(),
  read: (p) => files[p],
});
const added = (base, head) =>
  newGoModules({ base: side(base), head: side(head), changed: Object.keys(head) });
const one = (id = "example.com/Mod@v1.2.3", hash = HASH) =>
  added(
    { "go.mod": goMod("example.com/had v1.0.0") },
    {
      "go.mod": goMod("example.com/had v1.0.0", id.replace("@", " ")),
      "go.sum": goSum(id, hash),
    },
  );

/**
 * The three Go services. Records are numbered by age: a version `days` old is `10_000 - days`,
 * and the index lists versions seen as long ago as it is asked for.
 */
function services({ days = {}, index = 10, flood = false, broken = () => false, late = 0 } = {}) {
  const asked = [];
  const fetcher = async (url) => {
    asked.push(url);
    if (broken(url)) return new Response("no", { status: 500 });
    const { host, pathname, searchParams } = new URL(url);
    if (host === "index.golang.org") {
      const since = Date.parse(searchParams.get("since"));
      const back = Math.floor((NOW - since) / 86_400_000);
      const seen = Array.from({ length: index }, (_, i) => ({
        Path: `d${i < late ? 0 : back}.com/n${since % 1e9}x${i}`,
        Version: `v1.0.${i}`,
        Timestamp: new Date(since + i * 1000).toISOString(),
      }));
      // One owner's versions, recorded only now, in every place of the sample.
      if (flood) for (const [i, e] of seen.entries()) e.Path = `d0.com/evil/m${i}`;
      return new Response(seen.map((e) => JSON.stringify(e)).join("\n"));
    }
    if (host === "sum.golang.org") {
      const [module, version] = pathname
        .slice("/lookup/".length)
        .replace(/!([a-z])/g, (_, c) => c.toUpperCase())
        .split("@");
      const age = Number(/^d(\d+)\.com\//.exec(module)?.[1] ?? days[module] ?? 400);
      if (age < 0) return new Response("not found", { status: 404 });
      return new Response(
        `${10_000 - age}\n${goSum(`${module}@${version}`)}\ngo.sum database tree`,
      );
    }
    if (pathname.includes("missing")) return new Response("gone", { status: 410 });
    if (pathname.endsWith("/list")) return new Response("v1.0.0\nv1.2.3\n");
    if (pathname.endsWith(".mod"))
      return new Response(goMod("dep.com/a v1.0.0", "dep.com/b v1.0.0 // indirect"));
    return new Response(
      JSON.stringify({ Time: "2020-01-01T00:00:00Z", Origin: { URL: "https://example.com/r`x" } }),
    );
  };
  return { fetcher, asked };
}
const look = (found, s, more = {}) => reviewGo(found, { fetcher: s.fetcher, now: NOW, ...more });

describe("review-go-modules: which modules are new (AI-1475)", () => {
  it("GivenAddedRaisedAndKeptModules_WhenRead_ThenOnlyTheAddedOnesAreNew", () => {
    const base = { "go.mod": goMod("a.com/a v1.0.0", "b.com/b v1.0.0") };
    const head = {
      "go.mod": goMod("a.com/a v1.0.0", "b.com/b v1.1.0", "c.com/c v1.0.0 // indirect"),
      "svc/go.mod": "module y\nrequire d.com/d v0.1.0\n",
    };
    const found = added(base, head);
    expect([...found.fresh.keys()]).toEqual(["c.com/c@v1.0.0", "d.com/d@v0.1.0"]);
    expect(found.notChecked).toEqual([]);
  });

  it.each([
    "replace a.com/a => evil.com/a v1.0.0",
    "replace (\n\ta.com/a v1.0.0 => evil.com/a v1.0.0\n)",
    "require ( // hidden\n\tevil.com/a v1.0.0\n)",
    'require "evil.com/a" v1.0.0',
  ])("GivenALineThatCouldBringAModuleIn_WhenRead_ThenItIsNotChecked %#", (line) => {
    for (const path of ["go.mod", "go.work"]) {
      const { notChecked } = added({ [path]: "go 1.24\n" }, { [path]: `go 1.24\n${line}\n` });
      expect(notChecked).toEqual([
        { name: path, why: expect.stringMatching(/replacement of a module/) },
      ]);
    }
  });

  it("GivenAFolderReplacementTakenAway_WhenRead_ThenItIsNotChecked", () => {
    const mod = goMod("a.com/in v0.0.0");
    const { notChecked } = added(
      { "go.mod": `${mod}replace a.com/in => ./in\n` },
      { "go.mod": mod.replace("v0.0.0", "v1.0.0") },
    );
    expect(notChecked).toHaveLength(1);
  });

  it("GivenAGoSumWithASecondHashAfterMoreSpaces_WhenLookedUp_ThenItIsNotChecked", async () => {
    const files = { "go.mod": goMod("a.com/a v1.0.0") };
    files["go.sum"] = `${goSum("a.com/a@v1.0.0")}a.com/a  v1.0.0 h1:${"b".repeat(43)}=\n`;
    const { notChecked } = await look(added({}, files), services());
    expect(notChecked[0].why).toMatch(/isn't the one sum.golang.org has/);
  });

  it("GivenLinesThatBringNothingIn_WhenRead_ThenNothingIsReported", () => {
    const head = `module x\ngo 1.25\ntoolchain go1.25.1\n// note\nreplace a.com/a => ./a\nexclude a.com/a v1.0.0\ntool (\n\ta.com/a/cmd\n\ta.com/a/b\n)\n`;
    const found = added({ "go.mod": "module x\ngo 1.24\n" }, { "go.mod": head });
    expect([found.fresh.size, found.notChecked]).toEqual([0, []]);
  });

  it("GivenALinkedGoMod_WhenRead_ThenItIsNotChecked", () => {
    const head = { ...side({}), links: new Set(["go.mod"]) };
    const found = newGoModules({ base: side({}), head, changed: ["go.mod", "a.go"] });
    expect(found.notChecked).toEqual([{ name: "go.mod", why: "it is a link, not a file" }]);
  });

  it("GivenPathsAndVersions_WhenChecked_ThenTheRulesMatchTheContract", () => {
    for (const path of ["github.com/A/b.c", "x", "a.com/../b", "a.com/b@v1", "gopkg.in/yaml.v3"]) {
      expect(isModulePath(path), path).toBe(GoModulePath.safeParse(path).success);
    }
    expect(
      ["v1.2.3", "v0.0.0-20230101000000-abcdefabcdef", "v2.0.0+incompatible"].every(isGoVersion),
    ).toBe(true);
    expect(["1.2.3", "v1", "latest", "v1.2.3/..", undefined].some(isGoVersion)).toBe(false);
  });
});

describe("review-go-modules: lookups (AI-1475)", () => {
  it("GivenAnOldModule_WhenLookedUp_ThenItIsNamedWithItsFactsFromFixedHostsOnly", async () => {
    const s = services();
    const result = await look(one(), s);
    expect(result).toMatchObject({
      modules: ["example.com/Mod@v1.2.3"],
      lookedUp: 1,
      notChecked: [],
    });
    const text = goReport(result);
    expect(text).toContain("checksum database at least 365 days ago");
    expect(text).toContain("Commit date (its author sets it): 2020-01-01");
    expect(text).toContain("Source repository: `https://example.com/r'x`");
    expect(text).toContain("Tagged versions: 2");
    expect(text).toContain("Pulls in: `dep.com/a`, and 1 indirectly");
    expect(s.asked).toContain("https://proxy.golang.org/example.com/!mod/@v/v1.2.3.info");
    const hosts = new Set(s.asked.map((u) => new URL(u).host));
    expect([...hosts].sort()).toEqual(["index.golang.org", "proxy.golang.org", "sum.golang.org"]);
  });

  it("GivenABackdatedCommitRecordedYesterday_WhenLookedUp_ThenItsAgeIsNotConfirmed", async () => {
    // The proxy says 2020; the checksum database's order says otherwise.
    for (const age of [0, 1, 6, 7]) {
      const result = await look(one(), services({ days: { "example.com/Mod": age } }));
      expect(result.modules, String(age)).toEqual([]);
      expect(result.notChecked[0].why).toBe("can't confirm its version is at least 7 days old");
    }
    const old = await look(one(), services({ days: { "example.com/Mod": 8 } }));
    expect(old.modules).toHaveLength(1);
  });

  it("GivenIndexVersionsRecordedLate_WhenLookedUp_ThenTheyDontMakeAYoungModuleLookOld", async () => {
    const s = services({ days: { "example.com/Mod": 1 }, late: 2 });
    expect((await look(one(), s)).modules).toEqual([]);
  });

  it("GivenOneOwnersLateVersionsFillTheIndex_WhenLookedUp_ThenTheAgeIsUnknown", async () => {
    const s = services({ days: { "example.com/Mod": 1 }, flood: true });
    expect((await look(one(), s)).notChecked[0].why).toMatch(/age of its version couldn't be read/);
  });

  it.each([
    ["too few index entries", { index: 1 }, /age of its version couldn't be read/],
    ["no index", { broken: (u) => u.includes("index.") }, /age of its version couldn't be read/],
    ["no checksum database", { broken: (u) => u.includes("sum.") }, /couldn't be read/],
    ["no proxy", { broken: (u) => u.includes("proxy.") }, /couldn't be read: `it answered 500`/],
    ["no record", { days: { "example.com/Mod": -1 } }, /not in the checksum database/],
  ])("Given %s_WhenLookedUp_ThenItIsNotChecked", async (_what, over, why) => {
    const result = await look(one(), services(over));
    expect(result.modules).toEqual([]);
    expect(result.notChecked).toEqual([
      { name: "example.com/Mod@v1.2.3", why: expect.stringMatching(why) },
    ]);
  });

  it("GivenAModuleTheProxyLacks_WhenLookedUp_ThenItIsNotChecked", async () => {
    const result = await look(one("example.com/missing@v1.0.0"), services());
    expect(result.notChecked[0].why).toBe("not on proxy.golang.org");
  });

  it("GivenAGoSumThatPinsAnotherHashOrNone_WhenLookedUp_ThenItIsNotChecked", async () => {
    const wrong = await look(one(undefined, `h1:${"b".repeat(43)}=`), services());
    expect(wrong.notChecked[0].why).toBe("its go.sum hash isn't the one sum.golang.org has");
    const none = await look(added({}, { "go.mod": goMod("a.com/a v1.0.0") }), services());
    expect(none.notChecked[0].why).toMatch(/no hash for it/);
  });

  it("GivenAnUnsafeName_WhenLookedUp_ThenNoRequestIsMade", async () => {
    const s = services();
    const found = added({}, { "go.mod": goMod("evil.com/../x v1.0.0", "a.com/a latest") });
    const result = await look(found, s);
    expect(result.notChecked.map((n) => n.why)).toEqual(
      Array(2).fill("not a public Go module at one version"),
    );
    expect(s.asked).toEqual([]);
  });

  it("GivenMoreThanTheCapOrOutOfTime_WhenLookedUp_ThenTheRestIsNotChecked", async () => {
    const ids = Array.from(
      { length: MAX_LOOKUPS + 1 },
      (_, i) => `a.com/m${String(i).padStart(3, "0")}`,
    );
    const files = {
      "go.mod": goMod(...ids.map((m) => `${m} v1.0.0`)),
      "go.sum": ids.map((m) => goSum(`${m}@v1.0.0`)).join(""),
    };
    const result = await look(added({}, files), services());
    expect(result.lookedUp).toBe(MAX_LOOKUPS);
    expect(result.notChecked).toEqual([
      { name: `${ids.at(-1)}@v1.0.0`, why: "over the cap of 60 lookups" },
    ]);
    let t = 0;
    const slow = await look(one(), services(), { clock: () => (t += 200_000) });
    expect(slow.notChecked[0].why).toBe("out of time");
  });
});

describe("review-go-modules: the PR comment (AI-1475)", () => {
  const sha = "a".repeat(40);
  const findings = JSON.stringify({ summary: "", findings: [] });
  const go = { modules: ["a.com/a@v1.0.0"], lookedUp: 1, notChecked: ["b.com/<!--@v1"] };
  const body = (packages) =>
    evaluate({ role: "security", mode: "review", sha, findings, packages }).body;

  it("GivenGoModulesWithAndWithoutNpmPackages_WhenReviewed_ThenTheControlPlaneReadsBothMarkers", () => {
    for (const direct of [[], ["left-pad"]]) {
      const text = body({ direct, lookedUp: direct.length, notChecked: [], go });
      expect([...reviewedGoModules(text, sha)]).toEqual(go.modules);
      expect([...(reviewedPackages(text, sha) ?? [])]).toEqual(direct);
      expect(text).toContain("New Go modules: 1 looked up, 1 not checked: `b.com/!--@v1`.");
    }
    expect(body({ direct: [], lookedUp: 0, notChecked: [] })).not.toMatch(/Go modules|go-modules/);
  });

  it("GivenOddNames_WhenMarked_ThenTheyAreLeftOut", () => {
    expect(
      goModulesMarker({ modules: ["a.com/a@v1.0.0", "x --> y@v1.0.0", "a.com/a@v1.0.0@v2"] }),
    ).toBe("<!-- new-go-modules: a.com/a@v1.0.0 -->");
    expect(goModulesMarker(null)).toBe("");
    expect(goReport({ sections: [], notChecked: [] })).toBe("");
  });
});
