import { describe, expect, it } from "vitest";
import {
  addedGoModules,
  checkGoFiles,
  goModChanges,
  goModulesBody,
  goSumProblem,
  isLaterGoVersion,
} from "./packages-go";

const MOD = `module example.com/app

go 1.24.0

require golang.org/x/text v0.14.0

require golang.org/x/sys v0.15.0 // indirect

replace example.com/lib => ./lib
`;
const mod = (from: string | RegExp, to: string) => MOD.replace(from, to);
/** As `go get` writes it: one module added, one pulled in, one raised, blocks regrouped. */
const NEXT = `module example.com/app

go 1.24.0

require golang.org/x/text v0.21.0

require (
	golang.org/x/net v0.30.0 // indirect
	golang.org/x/oauth2 v0.24.0 // indirect
	golang.org/x/sys v0.15.0 // indirect
)

replace example.com/lib => ./lib
`;
const h1 = (c: string) => `h1:${c.repeat(43)}=`;
const hashes = (module: string, version: string) =>
  `${module} ${version} ${h1("a")}\n${module} ${version}/go.mod ${h1("b")}\n`;
const SUM = hashes("golang.org/x/sys", "v0.15.0") + hashes("golang.org/x/text", "v0.14.0");
const NEXT_SUM =
  SUM +
  hashes("golang.org/x/text", "v0.21.0") +
  hashes("golang.org/x/net", "v0.30.0") +
  hashes("golang.org/x/oauth2", "v0.24.0");
const named = [{ module: "golang.org/x/oauth2", dir: "." }];
const files = (goMod = NEXT, goSum = NEXT_SUM) => [
  { path: "go.mod", content: goMod },
  { path: "go.sum", content: goSum },
];
const before = new Map([
  ["go.mod", MOD],
  ["go.sum", SUM],
]);

describe("goModChanges (AI-1474)", () => {
  it("GivenAddedAndRaisedModules_WhenCompared_ThenEachIsNamedWithItsOldVersion", () => {
    expect(goModChanges("svc", MOD, NEXT)).toEqual([
      { module: "golang.org/x/text", dir: "svc", version: "v0.21.0", from: "v0.14.0" },
      { module: "golang.org/x/net", dir: "svc", version: "v0.30.0", from: null },
      { module: "golang.org/x/oauth2", dir: "svc", version: "v0.24.0", from: null },
    ]);
    expect(goModChanges(".", MOD, MOD)).toEqual([]);
  });

  it.each([
    ["the go line", mod("go 1.24.0", "go 1.25.0"), /changes its Go version/],
    ["a new toolchain line", mod("go 1.24.0", "go 1.24.0\n\ntoolchain go1.25.1"), /Go version/],
    ["a new replace", `${MOD}\nreplace golang.org/x/text => evil.example/x v1.0.0\n`, /more than/],
    ["a changed replace", mod("./lib", "../lib"), /more than the modules/],
    ["an exclude", `${MOD}\nexclude golang.org/x/text v0.14.0\n`, /more than the modules/],
    ["an exclude block", `${MOD}\nexclude (\n\tgolang.org/x/text v0.14.0\n)\n`, /more than/],
    ["a tool", `${MOD}\ntool golang.org/x/text/cmd/gotext\n`, /more than the modules/],
    ["another module name", mod("example.com/app", "example.com/other"), /more than the modules/],
    ["a whole-line comment", mod("go 1.24.0", "// hello\ngo 1.24.0"), /more than the modules/],
    ["a removal", mod("require golang.org/x/text v0.14.0\n", ""), /removes a module/],
    ["a lowered version", mod("v0.14.0", "v0.13.0"), /lowers a module's version/],
    [
      "a commit",
      mod("v0.14.0", "v0.15.1-0.20230101000000-abcdefabcdef"),
      /golang\.org\/x\/text at a commit with no version tag/,
    ],
    ["a comment on a module", mod("v0.14.0", "v0.14.0 // see http://x"), /adds a comment/],
    ["a private name", `${MOD}\nrequire internal/x v1.0.0\n`, /isn't a public module/],
    ["a module twice", `${MOD}\nrequire golang.org/x/text v0.21.0\n`, /can't be read/],
    ["a block left open", `${MOD}\nrequire (\n`, /can't be read/],
    ["a quoted name", `${MOD}\nrequire "golang.org/x/net" v0.1.0\n`, /can't be read/],
  ])("GivenA change of %s_WhenCompared_ThenItIsRefusedWithAReason", (_what, after, why) => {
    expect(goModChanges(".", MOD, after)).toMatch(why);
  });
});

describe("isLaterGoVersion", () => {
  it.each([
    ["v1.10.0", "v1.9.9"],
    ["v1.0.0", "v1.0.0-rc.1"],
    ["v1.0.0-rc.10", "v1.0.0-rc.2"],
    ["v1.0.0-rc.1", "v1.0.0-beta.3"],
    ["v1.0.0-rc.1.1", "v1.0.0-rc.1"],
    ["v1.0.0-rc", "v1.0.0-1"],
    ["v0.1.0", "v0.0.0-20230101000000-abcdefabcdef"],
    ["v3.0.0+incompatible", "v2.9.0+incompatible"],
  ])("Given%sAnd %s_WhenOrdered_ThenOnlyTheFirstIsLater", (a, b) => {
    expect(isLaterGoVersion(a, b)).toBe(true);
    expect(isLaterGoVersion(b, a)).toBe(false);
    expect(isLaterGoVersion(a, a)).toBe(false);
  });
});

describe("goSumProblem", () => {
  const changes = goModChanges(".", MOD, NEXT) as Exclude<ReturnType<typeof goModChanges>, string>;

  it("GivenOnlyNewHashes_WhenChecked_ThenItPasses", () => {
    expect(goSumProblem(SUM, NEXT_SUM, changes)).toBeNull();
  });

  it.each([
    ["without an old hash", NEXT_SUM.replace(/^.*\n/, ""), /removes a hash/],
    ["with an old hash changed", NEXT_SUM.replace(h1("a"), h1("c")), /removes a hash/],
    [
      "with a second hash",
      `${NEXT_SUM}golang.org/x/sys v0.15.0 ${h1("c")}\n`,
      /a second hash for a module version/,
    ],
    ["with other text", `${NEXT_SUM}hello\n`, /isn't a module's hash/],
    ["with a malformed hash", `${NEXT_SUM}golang.org/x/sys v0.16.0 h1:aa=\n`, /isn't a module's/],
    ["without a new module's hash", SUM, /has no hash for golang\.org\/x\/text/],
  ])("GivenA go.sum %s_WhenChecked_ThenItIsRefused", (_what, after, why) => {
    expect(goSumProblem(SUM, after, changes)).toMatch(why);
  });
});

describe("checkGoFiles", () => {
  it("GivenTheNamedModuleAdded_WhenChecked_ThenItsChangesAreReturned", () => {
    const changes = checkGoFiles(files(), named, before);
    if (typeof changes === "string") throw new Error(changes);
    expect(changes).toHaveLength(3);
    expect(addedGoModules(changes, named)).toEqual([
      { module: "golang.org/x/oauth2", dir: ".", version: "v0.24.0" },
    ]);
  });

  it("GivenAFolderWithNoGoSumYet_WhenChecked_ThenANewOneIsFine", () => {
    const goMod = "module example.com/app\n\ngo 1.24.0\n";
    const after = `${goMod}\nrequire golang.org/x/oauth2 v0.24.0 // indirect\n`;
    const sums = hashes("golang.org/x/oauth2", "v0.24.0");
    expect(checkGoFiles(files(after, sums), named, new Map([["go.mod", goMod]]))).toHaveLength(1);
  });

  it("GivenAnythingTheBuildDidntName_WhenChecked_ThenItIsRefused", () => {
    const refusal = (n: typeof named, f = files(), b: Map<string, string> = before) =>
      checkGoFiles(f, n, b);
    expect(refusal(named, files(), new Map())).toMatch(/isn't on the default branch/);
    expect(refusal([{ module: "golang.org/x/crypto", dir: "." }])).toMatch(/doesn't add/);
    // Raised, not added: the repo already had it.
    expect(refusal([{ module: "golang.org/x/text", dir: "." }])).toMatch(/doesn't add/);
    expect(refusal([{ ...named[0]!, dir: "svc" }])).toMatch(/no module the build named/);
    expect(refusal([...named, { ...named[0]!, dir: "svc" }])).toMatch(/a named folder has no/);
    const noCode = NEXT_SUM.replace(/^golang\.org\/x\/oauth2 v0\.24\.0 .*\n/m, "");
    expect(refusal(named, files(NEXT, noCode))).toMatch(/has no hash for golang\.org\/x\/oauth2/);
  });

  it("GivenMoreModulesThanAPersonReads_WhenChecked_ThenItIsRefused", () => {
    const many = Array.from({ length: 151 }, (_, i) => `example.com/m${i}`);
    const goMod = `${NEXT}\nrequire (\n${many.map((m) => `\t${m} v1.0.0\n`).join("")})\n`;
    const goSum = NEXT_SUM + many.map((m) => hashes(m, "v1.0.0")).join("");
    expect(checkGoFiles(files(goMod, goSum), named, before)).toMatch(/may change 150/);
  });
});

describe("goModulesBody", () => {
  it("GivenARaisedVersion_WhenThePrIsWritten_ThenItListsTheOldAndNewVersions", () => {
    const changes = goModChanges("svc", MOD, NEXT);
    if (typeof changes === "string") throw new Error(changes);
    const body = goModulesBody("AI-7", changes, [{ ...named[0]!, dir: "svc" }]);
    expect(body).toContain("- `golang.org/x/oauth2` v0.24.0 in `svc`");
    expect(body).toMatch(/Pulled in with that:\n\n- `golang\.org\/x\/net` v0\.30\.0 in `svc`/);
    expect(body).toMatch(
      /Versions this raises:\n\n- `golang\.org\/x\/text` from v0\.14\.0 to v0\.21\.0 in `svc`/,
    );
    expect(body.split("\n")[0]).not.toContain("AI-7");
  });
});
