import { describe, expect, it } from "vitest";
// The public entry, so these tests hold wherever the function lives.
import { classifyFailure, platformSignature } from "./index";

const CAP_LINE = "The change is 23178325 bytes; the cap is 5242880";

describe("platformSignature", () => {
  it("GivenTheSameRefusalAtAnotherSize_WhenSigned_ThenTheSignatureIsTheSame", () => {
    const a = platformSignature({ cause: "executor_limit", evidence: CAP_LINE, platform: true });
    const b = platformSignature({
      cause: "executor_limit",
      evidence: "The change is 9999999 bytes; the cap is 5242880",
      platform: true,
    });
    expect(a).toBe(b);
    expect(a).toMatch(/^executor_limit-[0-9a-f]{8}$/);
  });

  it("GivenAnotherBlockedHost_WhenSigned_ThenTheSignatureDiffers", () => {
    const sig = (host: string) =>
      platformSignature({
        cause: "sandbox_blocked",
        evidence: `could not resolve host ${host}`,
        platform: true,
      });
    expect(sig("proxy.golang.org")).not.toBe(sig("registry.npmjs.org"));
  });

  // AI-1430: the run keeps the executor's sandbox check reason as `classifyFailure` cuts it.
  const sandboxCheck = (said: string) =>
    classifyFailure({
      step: "build",
      platformFailure: true,
      error: `The sandbox check failed, so the agent did not run (a sandboxed Bash call could not write the checkout and .git with credentials unset): ${said}`,
    });
  const noCall = (reply: string) =>
    sandboxCheck(
      `the check made 0 Bash calls, not 1 (the model replied: ${JSON.stringify(reply)}); not caused by the ticket, nothing in it needs to change`,
    );
  const otherCommand = (command: string) =>
    sandboxCheck(`the check ran a different command: ${JSON.stringify(command)}`);

  it("GivenTheTwoRefusalsBehindAI1427AndAI1428_WhenSigned_ThenOneSignature", () => {
    const first = noCall("I won't run this command.");
    const second = noCall("I have concerns about this command.");

    expect(first.evidence).toMatch(/the model replied: "I won'…$/);
    expect(second.evidence).toMatch(/the model replied: "I have…$/);
    expect(platformSignature(first)).toBe(platformSignature(second));
  });

  it("GivenTwoDifferentCommandsFromTheCheckModel_WhenSigned_ThenOneSignature", () => {
    expect(platformSignature(otherCommand("git status"))).toBe(
      platformSignature(otherCommand("echo done")),
    );
  });

  it("GivenOtherExecutorWords_WhenSigned_ThenTheSignaturesDiffer", () => {
    const signatures = [
      noCall("I won't run this command."),
      otherCommand("git status"),
      sandboxCheck("the check made 2 Bash calls, not 1"),
    ].map(platformSignature);

    expect(new Set(signatures).size).toBe(3);
  });

  it("GivenOtherFailuresQuotingAModel_WhenSigned_ThenTheSignaturesDiffer", () => {
    const signatures = (["unknown", "sandbox_blocked"] as const).flatMap((cause) =>
      ["a wrong answer", "connection reset by peer"].flatMap((said) =>
        ["the model replied:", "the check ran a different command:"].map((words) =>
          platformSignature({ cause, evidence: `Eval failed, ${words} ${said}`, platform: true }),
        ),
      ),
    );

    expect(new Set(signatures).size).toBe(8);
  });
});
