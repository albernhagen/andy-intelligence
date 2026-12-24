import { describe, expect, it } from "vitest";
import { onboardingFixture } from "./onboarding-fixture";

describe("onboardingFixture", () => {
  it("gives token steps a pinned platform command for the repo", () => {
    const commands = onboardingFixture().steps.flatMap((s) => s.commands.map((c) => c.text));
    expect(commands.length).toBeGreaterThan(0);
    for (const text of commands) {
      expect(text).toMatch(
        /^npx -y github:albernhagen\/andy-intelligence#v\S+ token albernhagen\/widgets$/,
      );
    }
  });
});
