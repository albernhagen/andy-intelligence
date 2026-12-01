import { describe, expect, it } from "vitest";
import { descriptionFirstLine } from "./pull-request-body";

const LINK = "https://ai.andybernhagen.com/p/ai/t/AI-14";

describe("descriptionFirstLine", () => {
  it("GivenAPlainDescription_WhenRead_ThenItsFirstLineTrimmedAndCapped", () => {
    expect(descriptionFirstLine(`  ${LINK} \r\nsecond`)).toBe(LINK);
    expect(descriptionFirstLine("y".repeat(5000))).toHaveLength(256);
  });

  it("GivenNoDescription_WhenRead_ThenEmpty", () => {
    expect(descriptionFirstLine(null)).toBe("");
    expect(descriptionFirstLine(undefined)).toBe("");
    expect(descriptionFirstLine(" \n\n")).toBe("");
  });

  it("GivenAThreadsAttributionLines_WhenRead_ThenTheLineAfterThem", () => {
    const body = [
      '<!-- claude-projects-attribution: {"github_login":"someone"} -->',
      "_Requested by **Someone** · [project thread](https://claude.ai/code/project/x?thread=y)_",
      "",
      LINK,
      "",
      "What changed: x",
    ].join("\n");
    expect(descriptionFirstLine(body)).toBe(LINK);
  });

  it("GivenLeadingCommentsOnOneLineOrSeveral_WhenRead_ThenSkipped", () => {
    expect(descriptionFirstLine(`<!-- a --><!-- b -->${LINK}`)).toBe(LINK);
    expect(descriptionFirstLine(`<!--\nAI-9\n-->\r\n\r\n${LINK}\nmore`)).toBe(LINK);
  });

  it("GivenAnUnclosedComment_WhenRead_ThenEmptyAsNothingAfterItShows", () => {
    expect(descriptionFirstLine(`<!-- open\n${LINK}`)).toBe("");
  });

  it("GivenACommentAfterTheFirstLine_WhenRead_ThenTheFirstLineStands", () => {
    expect(descriptionFirstLine(`Fixes a bug <!-- AI-9 -->\n${LINK}`)).toBe(
      "Fixes a bug <!-- AI-9 -->",
    );
  });

  it("GivenMoreLeadingCommentsThanTheCap_WhenRead_ThenEmpty", () => {
    expect(descriptionFirstLine(`${"<!-- x -->\n".repeat(8)}${LINK}`)).toBe(LINK);
    expect(descriptionFirstLine(`${"<!-- x -->\n".repeat(9)}${LINK}`)).toBe("");
  });
});
