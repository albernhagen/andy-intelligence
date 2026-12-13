import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { FirstFillOutput, SECTION_EDIT_MAX_CHARS, SectionId } from "./sections";

// The schema the first-fill agent gets; FirstFillOutput is the control plane's check (AI-741).
const schema = JSON.parse(
  readFileSync(
    new URL("../../../../platform/procedures/first-fill.schema.json", import.meta.url),
    "utf8",
  ),
);

describe("first-fill result schema", () => {
  it("GivenTheAgentsSchema_WhenComparedWithTheCheck_ThenTheSectionIdsAndCapsMatch", () => {
    const item = schema.properties.sections.items;
    expect(item.properties.sectionId.enum).toEqual(SectionId.options);
    expect(item.properties.markdown.maxLength).toBe(SECTION_EDIT_MAX_CHARS);
    expect(schema.properties.sections.maxItems).toBe(SectionId.options.length);
    expect(schema.required).toEqual(["summary", "sections"]);
  });

  it("GivenOneSectionTwice_WhenChecked_ThenRejected", () => {
    const draft = { sectionId: "product.users", markdown: "Hikers." };
    expect(FirstFillOutput.safeParse({ summary: "s", sections: [draft, draft] }).success).toBe(
      false,
    );
    expect(FirstFillOutput.safeParse({ summary: "s", sections: [draft] }).success).toBe(true);
  });

  it("GivenABlankDraftOrAnUnknownField_WhenChecked_ThenRejected", () => {
    const blank = { summary: "s", sections: [{ sectionId: "product.users", markdown: "  " }] };
    expect(FirstFillOutput.safeParse(blank).success).toBe(false);
    expect(FirstFillOutput.safeParse({ summary: "s", sections: [], extra: 1 }).success).toBe(false);
  });
});
