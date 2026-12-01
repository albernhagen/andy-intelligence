import { describe, expect, it } from "vitest";
import { JsonStringField } from "./json-string-field";

/** AI-461: the reply read out of structured output as it streams. */

const read = (pieces: string[], field = "reply") => {
  const reader = new JsonStringField(field);
  return pieces.map((p) => reader.feed(p));
};

describe("JsonStringField", () => {
  it("GivenTheFieldFirst_WhenPiecesArrive_ThenItsTextComesOutAsWritten", () => {
    expect(read(['{"rep', 'ly": "Hel', "lo the", 're", "x": 1}'])).toEqual([
      "",
      "Hel",
      "lo the",
      "re",
    ]);
  });

  it("GivenEscapes_WhenCutAcrossPieces_ThenTheyDecodeWhole", () => {
    const pieces = ['{"reply":"a\\', 'nb \\"q\\" \\\\ \\u00', "e9 \\/ \\t", '|"'];
    expect(read(pieces).join("")).toBe('a\nb "q" \\ é / \t|');
  });

  it("GivenASurrogatePairCutInTwo_WhenFed_ThenNoPieceEndsOnHalfACharacter", () => {
    const out = read(['{"reply":"tea \\ud83c', '\\udf75 ok"}']);
    expect(out).toEqual(["tea ", "🍵 ok"]);
  });

  it("GivenTextAfterTheFieldEnds_WhenFed_ThenNothingMoreComesOut", () => {
    expect(read(['{"reply":"done","other":"', 'more"}', "x"])).toEqual(["done", "", ""]);
  });

  it("GivenAnotherFirstKeyOrANonString_WhenFed_ThenNothing", () => {
    expect(read(['{"other":"x","reply":"no"}']).join("")).toBe("");
    expect(read(['{"reply": 12}']).join("")).toBe("");
    expect(read(["x".repeat(300), '{"reply":"late"}']).join("")).toBe("");
  });

  it("GivenABadUnicodeEscapeOrAnUnknownOne_WhenFed_ThenItStillDecodes", () => {
    expect(read(['{"reply":"a\\uZZZZb\\qc"}']).join("")).toBe("a�bqc");
  });

  it("GivenAFieldNameWithRegexCharacters_WhenFed_ThenItIsMatchedLiterally", () => {
    expect(read(['{"a.b":"x"}'], "a.b").join("")).toBe("x");
    expect(read(['{"aXb":"x"}'], "a.b").join("")).toBe("");
  });
});
