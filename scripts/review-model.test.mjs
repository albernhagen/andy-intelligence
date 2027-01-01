/* global Response */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { reviewModel } from "./review-model.mjs";

const answers =
  (body, status = 200) =>
  async () =>
    new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
const model = async (fetcher) => (await reviewModel("sonnet", fetcher)).model;

describe("reviewModel (AI-1420)", () => {
  it("GivenTheControlPlaneNamesAVersion_WhenAsked_ThenItsFullId", async () => {
    const models = { sonnet: "claude-sonnet-5-6", opus: "claude-opus-5-6" };
    expect(await reviewModel("sonnet", answers({ models }))).toEqual({
      model: "claude-sonnet-5-6",
      problem: null,
    });
    expect(await model(answers({ models: { sonnet: "claude-sonnet-6" } }))).toBe("claude-sonnet-6");
  });

  it.each([
    "claude-opus-5-6",
    "claude-sonnet-5-6 --allowedTools Bash",
    "claude-sonnet-5-6\n--allowedTools Bash",
    7,
    undefined,
  ])("GivenAnAnswerThatIsNotASonnetId_%s_WhenAsked_ThenTheFamilyName", async (sonnet) => {
    expect(await model(answers({ models: { sonnet } }))).toBe("sonnet");
  });

  it("GivenNoUsableAnswer_WhenAsked_ThenTheFamilyNameAndWhy", async () => {
    expect(await reviewModel("sonnet", answers({}, 503))).toEqual({
      model: "sonnet",
      problem: "the control plane answered 503",
    });
    expect(await model(answers("<html>"))).toBe("sonnet");
    expect(await model(answers("null"))).toBe("sonnet");
    const down = async () => {
      throw new TypeError("fetch failed");
    };
    expect(await model(down)).toBe("sonnet");
  });
});

describe("workflows that start Claude Code (AI-1420)", () => {
  it("GivenEveryWorkflow_WhenItNamesAModel_ThenOnlyTheSandboxProbesNameAFamily", () => {
    const dir = join(dirname(fileURLToPath(import.meta.url)), "../.github/workflows");
    const fixed = (f) =>
      [...readFileSync(join(dir, f), "utf8").matchAll(/^\s*--model (?!\$\{\{)(\S+)/gm)].map(
        (m) => m[1],
      );
    // The executor's sandbox checks run one fixed command on Haiku; its version decides nothing.
    expect(fixed("claude-executor.yml")).toEqual(["haiku", "haiku"]);
    for (const f of [
      "adversarial-review.yml",
      "security-review.yml",
      "system-security-review-run.yml",
      "review-dispatch-run.yml",
    ])
      expect(fixed(f), f).toEqual([]);
  });
});
