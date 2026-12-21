import { describe, expect, it } from "vitest";
import { inParts } from "./use-idea-decisions";

// AI-1081: picks over 50 go to Up next in parts; a failed part stops the rest and says what moved.
describe("inParts", () => {
  const ids = Array.from({ length: 120 }, (_, i) => `t${i}`);

  it("GivenThreeParts_WhenAllSucceed_ThenEveryIdMovesInOrderInPartsOf50", async () => {
    const sizes: number[] = [];
    const result = await inParts(ids, async (part) => {
      sizes.push(part.length);
      return { moved: part.map((id) => ({ id })), skipped: [] };
    });
    expect(sizes).toEqual([50, 50, 20]);
    expect(result.moved).toEqual(ids);
    expect(result.failed).toEqual([]);
  });

  it("GivenTheThirdPartFails_WhenSent_ThenTheFirstHundredMovedAndTheRestFailed", async () => {
    let call = 0;
    const result = await inParts(ids, async (part) => {
      if (++call === 3) throw new Error("502");
      return { moved: part.map((id) => ({ id })), skipped: [] };
    });
    expect(result.moved).toEqual(ids.slice(0, 100));
    expect(result.failed).toEqual(ids.slice(100));
    expect(result.error).toContain("502");
  });
});
