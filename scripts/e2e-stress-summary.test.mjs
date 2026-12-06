import { describe, expect, it } from "vitest";
import { summarize } from "./e2e-stress-summary.mjs";

const test = (status) => ({
  status,
  results: [{ status: status === "expected" ? "passed" : "failed" }],
});

const report = (specsByFile, extra = {}) => ({
  stats: { duration: 125_400 },
  suites: Object.entries(specsByFile).map(([file, specs]) => ({
    title: file,
    file,
    specs: [],
    suites: [{ title: "group", specs: specs.map((s) => ({ ...s, file })) }],
  })),
  ...extra,
});

describe("summarize", () => {
  it("calls a run with every repeat passing deterministic", () => {
    const out = summarize(
      report({
        "a.spec.ts": [{ title: "a", line: 3, tests: Array(5).fill(test("expected")) }],
        "b.spec.ts": [{ title: "b", line: 9, tests: Array(5).fill(test("expected")) }],
      }),
      "apps/web",
    );
    expect(out).toContain("### e2e stress in `apps/web`");
    expect(out).toContain("**Deterministic:** 10 of 10 test runs passed, retries 0 (2m 5s).");
    expect(out).not.toContain("| Test |");
  });

  it("lists each test that failed in any repeat, most failures first", () => {
    const out = summarize(
      report({
        "a.spec.ts": [
          { title: "sometimes | breaks", line: 3, tests: [test("expected"), test("unexpected")] },
          { title: "always breaks", line: 7, tests: [test("unexpected"), test("unexpected")] },
          { title: "fine", line: 11, tests: [test("expected"), test("expected")] },
        ],
      }),
      ".",
    );
    expect(out).toContain("**Not deterministic:** 3 of 6 test runs failed");
    const rows = out.split("\n").filter((l) => l.startsWith("| ") && !/^\| (Test|---) /.test(l));
    expect(rows).toEqual([
      "| always breaks | `a.spec.ts:7` | 2 of 2 |",
      "| sometimes \\| breaks | `a.spec.ts:3` | 1 of 2 |",
    ]);
  });

  it("leaves skipped tests out of the count", () => {
    const out = summarize(
      report({
        "a.spec.ts": [{ title: "a", line: 1, tests: [test("expected"), test("skipped")] }],
      }),
      ".",
    );
    expect(out).toContain("1 of 1 test runs passed");
  });

  it("names run errors such as the time cap", () => {
    const out = summarize(
      report(
        {},
        { errors: [{ message: "Timed out waiting 1800s for the entire test run\nmore" }] },
      ),
      ".",
    );
    expect(out).toContain("- Timed out waiting 1800s for the entire test run");
  });

  it("says so when there is no report", () => {
    expect(summarize(null, "apps/web")).toContain("No report");
  });
});
