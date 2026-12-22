import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { BaselineConfig } from "@andy/contracts";
import {
  BASELINE_SECURITY_FLOOR,
  BASELINE_WORKFLOW_CHECKS,
  autoUpdatePaused,
  baselineOverrides,
  projectRequiredChecks,
  resolveBaseline,
  setAutoUpdatePause,
  setBaselineItem,
  setBaselineRequiredChecks,
  setBaselineRule,
  setCatchUpSkip,
  type BaselineManifestView,
} from "./baseline-config";
import { DomainError } from "./errors";

const readJson = (rel: string) =>
  JSON.parse(readFileSync(new URL(`../../../${rel}`, import.meta.url), "utf8"));

const now = new Date("2026-12-06T05:00:00.000Z");
const change = { actor: "user:andy" as const, now };
const manifest: BaselineManifestView = {
  managed: [
    { path: ".github/workflows/ci.yml" },
    { path: ".github/workflows/e2e.yml" },
    { path: ".github/workflows/security-scans.yml" },
    { path: "eslint.preset.js" },
    { path: ".github/dependabot.yml" },
    { path: ".github/dependabot.yml" },
  ],
  lines: [{ path: ".gitignore" }],
};
const rules = ["protect-tags/update", "protect-main/deletion"];

const refused = (fn: () => unknown, code: DomainError["code"]) => {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(DomainError);
    expect((e as DomainError).code).toBe(code);
    return (e as DomainError).message;
  }
  throw new Error("expected a DomainError");
};

describe("resolveBaseline", () => {
  it("Given no config_When resolved_Then every path is written and nothing is dropped", () => {
    const r = resolveBaseline(manifest, null);
    expect(r.write).toEqual([
      ".github/workflows/ci.yml",
      ".github/workflows/e2e.yml",
      ".github/workflows/security-scans.yml",
      "eslint.preset.js",
      ".github/dependabot.yml",
      ".gitignore",
    ]);
    expect(r.notDrift).toEqual([]);
    expect(r.droppedChecks).toEqual([]);
  });

  it("Given an off workflow and a kept-local file_When resolved_Then neither is written or drift, and only the off one drops its check", () => {
    let config = setBaselineItem(
      "medi",
      null,
      manifest,
      ".github/workflows/e2e.yml",
      {
        state: "off",
        reason: "No UI yet",
      },
      change,
    );
    config = setBaselineItem(
      "medi",
      config,
      manifest,
      ".github/workflows/ci.yml",
      {
        state: "keep-local",
        reason: "Monorepo matrix",
        keptAtVersion: "abc1234",
      },
      change,
    );
    const r = resolveBaseline(manifest, config);
    expect(r.write).not.toContain(".github/workflows/e2e.yml");
    expect(r.write).not.toContain(".github/workflows/ci.yml");
    expect(r.notDrift).toEqual([".github/workflows/ci.yml", ".github/workflows/e2e.yml"]);
    expect(r.off).toEqual([".github/workflows/e2e.yml"]);
    expect(r.keptLocal).toEqual([{ path: ".github/workflows/ci.yml", keptAtVersion: "abc1234" }]);
    expect(r.droppedChecks).toEqual(["e2e"]);
    expect(projectRequiredChecks(["check", "e2e", "scans"], r)).toEqual(["check", "scans"]);
  });

  it("Given a path added to the manifest later_When resolved_Then it follows (new items default on)", () => {
    const config = setBaselineItem(
      "medi",
      null,
      manifest,
      "eslint.preset.js",
      {
        state: "off",
        reason: "Own lint",
      },
      change,
    );
    const later = { ...manifest, managed: [...manifest.managed, { path: "new.json" }] };
    expect(resolveBaseline(later, config).write).toContain("new.json");
  });

  it("Given a stored floor deviation (set before the path joined the floor)_When resolved_Then it is followed and reported", () => {
    const config: BaselineConfig = {
      projectId: "medi",
      items: {
        ".github/workflows/security-scans.yml": {
          state: "off",
          reason: "old",
          keptAtVersion: null,
          updatedAt: now.toISOString(),
          updatedBy: "user:andy",
        },
        "gone.yml": {
          state: "off",
          reason: "old",
          keptAtVersion: null,
          updatedAt: now.toISOString(),
          updatedBy: "user:andy",
        },
      },
      rules: {
        "protect-main/deletion": {
          state: "off",
          reason: "old",
          keptAtVersion: null,
          updatedAt: now.toISOString(),
          updatedBy: "user:andy",
        },
      },
      catchUpSkips: {},
      autoUpdatePausedUntil: null,
      requiredChecks: [],
      updatedAt: now.toISOString(),
    };
    const r = resolveBaseline(manifest, config);
    expect(r.write).toContain(".github/workflows/security-scans.yml");
    expect(r.droppedChecks).toEqual([]);
    expect(r.rulesOff).toEqual([]);
    expect(r.floorIgnored).toEqual([
      ".github/workflows/security-scans.yml",
      "protect-main/deletion",
    ]);
    expect(r.stale).toEqual(["gone.yml"]);
  });

  it("Given an off and a kept-local rule_When resolved_Then each is listed", () => {
    let config = setBaselineRule(
      "medi",
      null,
      rules,
      "protect-tags/update",
      {
        state: "off",
        reason: "Solo repo",
      },
      change,
    );
    config = setBaselineRule(
      "medi",
      config,
      [...rules, "x/required_status_checks"],
      "x/required_status_checks",
      {
        state: "keep-local",
        reason: "Own list",
      },
      change,
    );
    const r = resolveBaseline(manifest, config);
    expect(r.rulesOff).toEqual(["protect-tags/update"]);
    expect(r.rulesKeptLocal).toEqual(["x/required_status_checks"]);
  });
});

describe("setBaselineItem", () => {
  it.each(BASELINE_SECURITY_FLOOR.paths)(
    "Given floor path %s_When set off or keep-local_Then it is refused",
    (path) => {
      const m = { managed: [{ path }] };
      for (const state of ["off", "keep-local"] as const) {
        expect(
          refused(
            () => setBaselineItem("medi", null, m, path, { state, reason: "x" }, change),
            "forbidden",
          ),
        ).toMatch(/security floor/);
      }
    },
  );

  it("Given no reason_When set off_Then it is refused", () => {
    refused(
      () => setBaselineItem("medi", null, manifest, "eslint.preset.js", { state: "off" }, change),
      "invalid_field",
    );
    refused(
      () =>
        setBaselineItem(
          "medi",
          null,
          manifest,
          "eslint.preset.js",
          { state: "keep-local", reason: "  " },
          change,
        ),
      "invalid_field",
    );
  });

  it("Given a path not in the manifest_When set off_Then it is refused", () => {
    refused(
      () =>
        setBaselineItem("medi", null, manifest, "nope.yml", { state: "off", reason: "x" }, change),
      "invalid_field",
    );
  });

  it("Given a deviation_When set back to follow_Then the entry is removed", () => {
    const off = setBaselineItem(
      "medi",
      null,
      manifest,
      "eslint.preset.js",
      { state: "off", reason: "x" },
      change,
    );
    expect(off.items["eslint.preset.js"]).toMatchObject({
      state: "off",
      reason: "x",
      updatedBy: "user:andy",
    });
    const back = setBaselineItem(
      "medi",
      off,
      manifest,
      "eslint.preset.js",
      { state: "follow" },
      change,
    );
    expect(back.items).toEqual({});
  });

  it("Given keptAtVersion on an off item_When set_Then it is dropped", () => {
    const off = setBaselineItem(
      "medi",
      null,
      manifest,
      "eslint.preset.js",
      {
        state: "off",
        reason: "x",
        keptAtVersion: "abc1234",
      },
      change,
    );
    expect(off.items["eslint.preset.js"]?.keptAtVersion).toBeNull();
  });

  it("Given an agent actor_When it sets an item_Then it is refused", () => {
    refused(
      () =>
        setBaselineItem(
          "medi",
          null,
          manifest,
          "eslint.preset.js",
          { state: "off", reason: "x" },
          {
            actor: "agent:run-1",
            now,
          },
        ),
      "forbidden",
    );
  });
});

describe("setter limits", () => {
  it("Given a keptAtVersion that isn't a SHA_When kept local_Then it is refused, not a schema error", () => {
    refused(
      () =>
        setBaselineItem(
          "medi",
          null,
          manifest,
          "eslint.preset.js",
          {
            state: "keep-local",
            reason: "x",
            keptAtVersion: "zzz",
          },
          change,
        ),
      "invalid_field",
    );
  });

  it("Given 50 rule deviations_When a 51st is set_Then it is refused", () => {
    const known = Array.from({ length: 51 }, (_, i) => `r${i}/pull_request`);
    let config = null as BaselineConfig | null;
    for (const rule of known.slice(0, 50)) {
      config = setBaselineRule("medi", config, known, rule, { state: "off", reason: "x" }, change);
    }
    expect(
      refused(
        () =>
          setBaselineRule("medi", config, known, known[50]!, { state: "off", reason: "x" }, change),
        "invalid_field",
      ),
    ).toMatch(/at most 50/);
  });
});

describe("setBaselineRule", () => {
  it.each(BASELINE_SECURITY_FLOOR.rules)(
    "Given floor rule %s_When set off_Then it is refused",
    (rule) => {
      refused(
        () => setBaselineRule("medi", null, [rule], rule, { state: "off", reason: "x" }, change),
        "forbidden",
      );
    },
  );

  it("Given an unknown rule_When set off_Then it is refused", () => {
    refused(
      () =>
        setBaselineRule(
          "medi",
          null,
          rules,
          "protect-main/merge_queue",
          { state: "off", reason: "x" },
          change,
        ),
      "invalid_field",
    );
  });
});

describe("setCatchUpSkip and setAutoUpdatePause", () => {
  it("Given a reason_When a catch-up is skipped and then cleared_Then it is stored and removed", () => {
    const skipped = setCatchUpSkip("medi", null, ["ai-520"], "ai-520", "Not ours", change);
    expect(skipped.catchUpSkips["ai-520"]).toMatchObject({ reason: "Not ours" });
    expect(
      setCatchUpSkip("medi", skipped, ["ai-520"], "ai-520", null, change).catchUpSkips,
    ).toEqual({});
    refused(() => setCatchUpSkip("medi", null, ["ai-520"], "ai-520", " ", change), "invalid_field");
  });

  it("Given an unknown catch-up id_When skipped_Then it is refused", () => {
    refused(
      () => setCatchUpSkip("medi", null, ["ai-520"], "x".repeat(101), "r", change),
      "invalid_field",
    );
  });

  it("Given a pause_When set within 90 days_Then updates wait until it passes", () => {
    const until = new Date("2026-12-20T00:00:00.000Z");
    const paused = setAutoUpdatePause("medi", null, until, change);
    expect(autoUpdatePaused(paused, now)).toBe(true);
    expect(autoUpdatePaused(paused, new Date("2026-12-21T00:00:00.000Z"))).toBe(false);
    expect(autoUpdatePaused(setAutoUpdatePause("medi", paused, null, change), now)).toBe(false);
    expect(autoUpdatePaused(null, now)).toBe(false);
  });

  it("Given a pause in the past or past 90 days_When set_Then it is refused", () => {
    refused(
      () => setAutoUpdatePause("medi", null, new Date("2026-12-01T00:00:00Z"), change),
      "invalid_field",
    );
    refused(
      () => setAutoUpdatePause("medi", null, new Date("2027-04-01T00:00:00Z"), change),
      "invalid_field",
    );
  });
});

describe("the floor and check map agree with the baseline files", () => {
  const real = readJson("platform/baseline/manifest.json") as BaselineManifestView;
  const paths = new Set(real.managed.map((e) => e.path));
  const ruleset = readJson("platform/baseline/github/ruleset-main.json") as {
    name: string;
    rules: { type: string; parameters?: { required_status_checks?: { context: string }[] } }[];
  };
  const sourceOnly = readJson("platform/baseline/github/source-only.json") as {
    required_status_checks: string[];
  };

  it("Given the manifest_When the floor and check map name a path_Then it is a managed path", () => {
    for (const p of [...BASELINE_SECURITY_FLOOR.paths, ...Object.keys(BASELINE_WORKFLOW_CHECKS)]) {
      expect(paths, p).toContain(p);
    }
  });

  it("Given ruleset-main.json_When the floor names a rule_Then the ruleset has it", () => {
    const keys = ruleset.rules.map((r) => `${ruleset.name}/${r.type}`);
    for (const rule of BASELINE_SECURITY_FLOOR.rules) expect(keys, rule).toContain(rule);
  });

  it("Given each required check a managed repo gets_When mapped_Then exactly one workflow reports it", () => {
    const required = ruleset.rules
      .flatMap((r) => r.parameters?.required_status_checks ?? [])
      .map((c) => c.context)
      .filter((c) => !sourceOnly.required_status_checks.includes(c));
    const mapped = Object.values(BASELINE_WORKFLOW_CHECKS).flat();
    expect([...required].sort()).toEqual([...mapped].sort());
  });
});

describe("baselineOverrides", () => {
  it("Given no deviations_When mirrored_Then there is nothing to record", () => {
    expect(baselineOverrides(resolveBaseline(manifest, null), null)).toBeNull();
  });

  it("Given off, kept and stale settings_When mirrored_Then only the ones that apply are recorded, sorted, with their reasons", () => {
    let config = setBaselineItem(
      "medi",
      null,
      manifest,
      "eslint.preset.js",
      { state: "keep-local", reason: "Own lint rules", keptAtVersion: "abc1234" },
      change,
    );
    config = setBaselineItem(
      "medi",
      config,
      manifest,
      ".github/workflows/e2e.yml",
      { state: "off", reason: "No UI yet" },
      change,
    );
    config = setBaselineRule(
      "medi",
      config,
      rules,
      "protect-tags/update",
      {
        state: "off",
        reason: "Tags move by hand",
      },
      change,
    );
    const stale = {
      ...config,
      items: { ...config.items, "gone.txt": { ...config.items["eslint.preset.js"]! } },
    } as BaselineConfig;
    const out = baselineOverrides(resolveBaseline(manifest, stale), stale);
    expect(out).toEqual({
      paths: {
        ".github/workflows/e2e.yml": { state: "off", reason: "No UI yet" },
        "eslint.preset.js": { state: "keep-local", reason: "Own lint rules" },
      },
      rules: { "protect-tags/update": { state: "off", reason: "Tags move by hand" } },
    });
    expect(Object.keys(out!.paths)).toEqual([".github/workflows/e2e.yml", "eslint.preset.js"]);
  });
});

describe("project required checks (AI-795)", () => {
  const platform = ["check", "e2e", "scans"];
  const set = (checks: string[], config: BaselineConfig | null = null) =>
    setBaselineRequiredChecks("medi", config, platform, checks, change);
  const refused = (checks: string[], message: RegExp) => {
    let err: unknown;
    try {
      set(checks);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(DomainError);
    expect((err as DomainError).code).toBe("invalid_field");
    expect((err as DomainError).message).toMatch(message);
  };

  it("Given no project checks_When resolved_Then nothing is added and nothing is mirrored", () => {
    const r = resolveBaseline(manifest, set([]));
    expect(r.addedChecks).toEqual([]);
    expect(projectRequiredChecks(platform, r)).toEqual(platform);
    expect(baselineOverrides(r, set([]))).toBeNull();
  });

  it("Given project checks_When resolved_Then they are required after the platform's and mirrored", () => {
    const config = set(["check-go", "lint go"]);
    expect(config.requiredChecks).toEqual(["check-go", "lint go"]);
    const r = resolveBaseline(manifest, config);
    expect(r.addedChecks).toEqual(["check-go", "lint go"]);
    expect(projectRequiredChecks(platform, r)).toEqual([...platform, "check-go", "lint go"]);
    expect(baselineOverrides(r, config)).toEqual({
      paths: {},
      rules: {},
      requiredChecks: ["check-go", "lint go"],
    });
  });

  it("Given a platform check_When named_Then it is refused naming that check", () => {
    refused(["check-go", "e2e"], /^e2e is a platform required check already/);
  });

  it("Given an empty, malformed or repeated name_When set_Then each is refused naming the problem", () => {
    refused([""], /needs a name/);
    refused(["  "], /needs a name/);
    refused(["check go "], /isn't a check name/);
    refused(["go;rm"], /isn't a check name/);
    refused(["x".repeat(101)], /isn't a check name/);
    refused(["check-go", "check-go"], /check-go is listed twice/);
  });

  it("Given more than the cap_When set_Then it is refused", () => {
    refused(
      Array.from({ length: 21 }, (_, i) => `job-${i}`),
      /at most 20 project required checks/,
    );
    expect(set(Array.from({ length: 20 }, (_, i) => `job-${i}`)).requiredChecks).toHaveLength(20);
  });

  it("Given an agent actor_When it sets checks_Then it is refused", () => {
    expect(() =>
      setBaselineRequiredChecks("medi", null, platform, ["check-go"], {
        actor: "agent:run-1",
        now,
      }),
    ).toThrow(DomainError);
  });

  it("Given an empty list_When set over a list_Then it is cleared", () => {
    expect(set([], set(["check-go"])).requiredChecks).toEqual([]);
  });

  it("Given a config stored before the field_When parsed_Then it has no project checks", () => {
    const old: Partial<BaselineConfig> = { ...set([]) };
    delete old.requiredChecks;
    expect(resolveBaseline(manifest, old as BaselineConfig).addedChecks).toEqual([]);
  });
});
