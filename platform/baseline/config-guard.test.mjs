import { describe, expect, it } from "vitest";
import { applyPlan, checkResults, mirroredDeviations } from "./config-guard.mjs";

const record = (overrides) => JSON.stringify({ source: "a/b", version: "abc", overrides });
const configured = record({
  paths: { ".github/workflows/adversarial-review.yml": { state: "off", reason: "x" } },
  rules: { "protect-main/required_linear_history": { state: "keep-local", reason: "y" } },
});
const ALL = ["repo", "security", "actions", "labels", "ruleset", "tags", "tag-create"];

describe("mirroredDeviations", () => {
  it("counts off and keep-local entries, never follow or junk", () => {
    expect(mirroredDeviations(configured)).toBe(2);
    expect(
      mirroredDeviations(
        record({ paths: { a: { state: "follow" }, b: "off", c: null }, rules: [] }),
      ),
    ).toBe(0);
  });

  it("is 0 with no record or no overrides, null when the record isn't JSON", () => {
    expect(mirroredDeviations(null)).toBe(0);
    expect(mirroredDeviations(JSON.stringify({ source: "a/b" }))).toBe(0);
    expect(mirroredDeviations("{not json")).toBeNull();
  });
});

describe("applyPlan", () => {
  it("applies every section when the repo mirrors no config", () => {
    expect(applyPlan(ALL, null)).toEqual({ names: ALL, held: [], reason: null });
    expect(applyPlan(ALL, record(undefined)).held).toEqual([]);
  });

  it("holds the ruleset sections with the reason when the project has a config", () => {
    const plan = applyPlan(ALL, configured);
    expect(plan.names).toEqual(["repo", "security", "actions", "labels"]);
    expect(plan.held).toEqual(["ruleset", "tags", "tag-create"]);
    expect(plan.reason).toContain("records 2 baseline config deviations");
    expect(plan.reason).toContain("Apply settings");
  });

  it("holds them too when the record can't be read (fail closed)", () => {
    const plan = applyPlan(ALL, "{not json");
    expect(plan.held).toEqual(["ruleset", "tags", "tag-create"]);
    expect(plan.reason).toContain("isn't JSON");
  });

  it("never takes which items deviate from the repo: same plan whatever ids the record names", () => {
    const other = record({ rules: { "protect-main/deletion": { state: "off", reason: "z" } } });
    expect(applyPlan(ALL, other).names).toEqual(applyPlan(ALL, configured).names);
  });
});

describe("checkResults", () => {
  const results = [
    { section: "labels", status: "drift", diffs: [{ setting: "bug" }] },
    { section: "ruleset", status: "drift", diffs: [{ setting: "rules" }] },
    { section: "files", status: "drift", diffs: [{ setting: "a.yml" }] },
    { section: "tags", status: "ok", diffs: [] },
  ];

  it("leaves every result as is with no config mirrored, or a broken record", () => {
    expect(checkResults(results, null)).toEqual({ results, note: null });
    expect(checkResults(results, "{not json")).toEqual({ results, note: null });
  });

  it("reports a config's sections as differs, not drift, keeping their diffs", () => {
    const { results: out, note } = checkResults(results, configured);
    expect(out.map((r) => r.status)).toEqual(["drift", "differs", "differs", "ok"]);
    expect(out[1].diffs).toEqual(results[1].diffs);
    expect(note).toContain("Not counted as drift");
  });

  it("gives no note when no config section differs", () => {
    expect(checkResults([results[0], results[3]], configured).note).toBeNull();
  });
});
