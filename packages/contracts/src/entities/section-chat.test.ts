import { describe, expect, it } from "vitest";
import {
  SECTION_CHAT_LIMITS,
  SectionChatEditsInput,
  sectionChatEditsJsonSchema,
} from "./section-chat";

describe("section chat contracts", () => {
  it("GivenTheEditsSchema_WhenConverted_ThenTheModelSeesSectionIdsAndNoSchemaKey", () => {
    const schema = sectionChatEditsJsonSchema();
    expect(schema.$schema).toBeUndefined();
    expect(JSON.stringify(schema)).toContain("product.users");
  });

  it("GivenTooManyEdits_WhenParsed_ThenRefused", () => {
    const edit = { sectionId: "product.users", markdown: "x" };
    const edits = Array.from({ length: SECTION_CHAT_LIMITS.edits + 1 }, () => edit);
    expect(SectionChatEditsInput.safeParse({ edits }).success).toBe(false);
    expect(SectionChatEditsInput.safeParse({ edits: [edit] }).success).toBe(true);
  });
});
