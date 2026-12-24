import { describe, expect, it } from "vitest";
import { EvalCaseResult, type Evaluator } from "../ports";

/**
 * Evaluator contract (M1.17: Agent evals v1). `make` gets cases to script: `pass` runs and
 * passes, `fail` runs with one failed check, `error` gives no usable output.
 * @public Used by the fakes' tests and scripts/evals through `exports.gen.ts`, which knip doesn't follow.
 */
export function evaluatorContract(
  name: string,
  make: (script: Record<string, "pass" | "fail" | "error">) => Promise<Evaluator>,
): void {
  describe(`Evaluator contract: ${name}`, () => {
    it("returns one valid result per case, in request order", async () => {
      const evaluator = await make({ b: "fail", a: "pass", c: "error" });
      const run = await evaluator.runSuite("suite", { caseIds: ["b", "a", "c"], maxCases: 5 });
      expect(run.suite).toBe("suite");
      expect(run.cases.map((r) => EvalCaseResult.parse(r).caseId)).toEqual(["b", "a", "c"]);
    });

    it("passes only a case that ran with no failures", async () => {
      const evaluator = await make({ a: "pass", b: "fail", c: "error" });
      const run = await evaluator.runSuite("suite", { caseIds: ["a", "b", "c"], maxCases: 5 });
      const [a, b, c] = run.cases;
      expect(a).toMatchObject({ status: "ran", passed: true, failures: [] });
      expect(b).toMatchObject({ status: "ran", passed: false });
      expect(b!.failures.length).toBeGreaterThan(0);
      expect(c).toMatchObject({ status: "error", passed: false });
    });

    it("refuses more cases than the cap before running any", async () => {
      const evaluator = await make({ a: "pass", b: "pass" });
      await expect(
        evaluator.runSuite("suite", { caseIds: ["a", "b"], maxCases: 1 }),
      ).rejects.toMatchObject({ name: "EvalCapError" });
    });

    it("runs nothing for no cases", async () => {
      const evaluator = await make({});
      const run = await evaluator.runSuite("suite", { caseIds: [], maxCases: 1 });
      expect(run.cases).toEqual([]);
    });
  });
}
