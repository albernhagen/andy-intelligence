import { HarnessKey, ProviderKey, type Route } from "@andy/contracts";
import { describe, expect, it } from "vitest";
import { HARNESS_PROVIDERS, ROUTE_MODEL_MAX, isClaudeModel, routeProblem } from "./routing-rules";
import { TIER_ROUTES } from "./tiers";

/** A model each harness accepts, so a pair test checks only harness ↔ provider. */
const MODEL_FOR: Record<HarnessKey, string> = {
  "claude-code": "sonnet",
  direct: "claude-sonnet-5-5",
};

const pairs = HarnessKey.options.flatMap((harness) =>
  ProviderKey.options.map((provider) => ({ harness, provider })),
);

describe("routeProblem: harness and provider", () => {
  // 2 harnesses × 2 providers (ADR-0273). A new harness or provider fails here: give it a rule.
  it("GivenEveryHarnessAndProvider_WhenListed_ThenTheTableCoversAllFourPairs", () => {
    expect(pairs).toHaveLength(4);
  });

  it("GivenClaudeCode_WhenCheckedOnTheApiKeyProvider_ThenItPasses", () => {
    expect(
      routeProblem({ harness: "claude-code", provider: "claude-api", model: "opus" }),
    ).toBeNull();
  });

  it.each(pairs)(
    "GivenHarness$harnessOnProvider$provider_WhenChecked_ThenOnlyItsOwnProvidersPass",
    ({ harness, provider }) => {
      const problem = routeProblem({ harness, provider, model: MODEL_FOR[harness] });
      if (HARNESS_PROVIDERS[harness].includes(provider)) {
        expect(problem).toBeNull();
      } else {
        expect(problem).toContain(harness);
        expect(problem).toContain(provider);
      }
    },
  );
});

describe("routeProblem: model", () => {
  const claudeCode = (model: string): Route => ({
    harness: "claude-code",
    provider: "claude-sub",
    model,
  });

  it.each(["gpt-5", "gemini-2.5-pro", "anthropic/claude-opus"])(
    "GivenClaudeCodeWithNonClaudeModel%s_WhenChecked_ThenItIsRefusedNamingTheModel",
    (model) => {
      expect(routeProblem(claudeCode(model))).toBe(
        `agent tool claude-code takes only Claude models, not ${model}`,
      );
    },
  );

  it.each(["opus", "sonnet", "haiku", "sonnet[1m]", "claude-opus-5-5", "Claude-Sonnet-5-5"])(
    "GivenClaudeCodeWithClaudeModel%s_WhenChecked_ThenNull",
    (model) => {
      expect(routeProblem(claudeCode(model))).toBeNull();
    },
  );

  it.each([
    ["empty", "", "the model id is empty"],
    ["blank", "   ", "the model id is empty"],
    [
      "too long",
      "x".repeat(ROUTE_MODEL_MAX + 1),
      `the model id is ${ROUTE_MODEL_MAX + 1} characters (at most ${ROUTE_MODEL_MAX})`,
    ],
  ])("GivenA%sModelId_WhenChecked_ThenRefused", (_, model, reason) => {
    expect(routeProblem({ harness: "direct", provider: "claude-api", model })).toBe(reason);
  });

  it("GivenAModelIdAtTheLimit_WhenChecked_ThenNull", () => {
    const model = `claude-${"x".repeat(ROUTE_MODEL_MAX - 7)}`;
    expect(routeProblem({ harness: "direct", provider: "claude-api", model })).toBeNull();
  });

  it("GivenADirectRouteWithANonClaudeModel_WhenChecked_ThenRefusedNamingTheModel", () => {
    expect(routeProblem({ harness: "direct", provider: "claude-api", model: "gpt-5" })).toBe(
      "agent tool direct takes only Claude models, not gpt-5",
    );
  });

  it("GivenTodaysTierRoutes_WhenChecked_ThenEachIsCompatible", () => {
    expect(Object.values(TIER_ROUTES).map(routeProblem)).toEqual([null, null]);
  });
});

describe("isClaudeModel", () => {
  it.each([
    ["opusplan", true],
    ["claude-haiku-5-5", true],
    ["sonnet-ish", false],
    ["opus[1m]", true],
    ["[".repeat(50_000) + "]", false],
    ["gpt-5", false],
  ])("GivenModel%s_WhenChecked_Then%s", (model, expected) => {
    expect(isClaudeModel(model)).toBe(expected);
  });
});

describe("routeProblem: effort (AI-675)", () => {
  const claude = (model: string, effort: "low" | "medium" | "high" | "xhigh" | "max") =>
    routeProblem({ harness: "claude-code", provider: "claude-sub", model, effort });

  it("GivenAClaudeAliasOrCurrentModel_WhenAnyEffortIsSet_ThenNoProblem", () => {
    for (const effort of ["low", "medium", "high", "xhigh", "max"] as const) {
      expect(claude("opus", effort)).toBeNull();
      expect(claude("claude-sonnet-5-5", effort)).toBeNull();
    }
  });

  it("GivenAHarnessThatIsntClaudeCode_WhenEffortIsSet_ThenRefusedWithTheReason", () => {
    expect(
      routeProblem({ harness: "direct", provider: "claude-api", model: "opus", effort: "low" }),
    ).toBe("effort applies only to Claude models on agent tool claude-code, not direct");
  });

  it("GivenAModelThatTakesNoOrFewerLevels_WhenSet_ThenRefusedWithTheReason", () => {
    expect(claude("claude-haiku-4-5", "low")).toBe("model claude-haiku-4-5 takes no effort level");
    expect(claude("claude-opus-4-5", "max")).toBe(
      "model claude-opus-4-5 takes effort low, medium or high only",
    );
    expect(claude("claude-opus-4-6", "xhigh")).toContain("not xhigh");
    expect(claude("claude-opus-4-6", "max")).toBeNull();
  });

  it("GivenNoEffort_ThenTodaysRulesOnly", () => {
    expect(
      routeProblem({ harness: "claude-code", provider: "claude-sub", model: "claude-haiku-4-5" }),
    ).toBeNull();
  });
});
