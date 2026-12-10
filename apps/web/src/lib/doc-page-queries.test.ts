import { describe, expect, it } from "vitest";
import { fileUrl, sectionUrl } from "@/lib/doc-page-queries";

/** AI-739: links from a section to its file on GitHub. */
const REPO = "albernhagen/andy-intelligence";

describe("section links", () => {
  it("GivenAFileAHeadingOrAFolder_WhenLinked_ThenBlobAnchorOrTree", () => {
    expect(sectionUrl(REPO, "main", "docs/product/users.md")).toBe(
      `https://github.com/${REPO}/blob/main/docs/product/users.md`,
    );
    expect(sectionUrl(REPO, "main", "docs/product/brief.md#users-and-business")).toBe(
      `https://github.com/${REPO}/blob/main/docs/product/brief.md#users-and-business`,
    );
    expect(sectionUrl(REPO, "main", "docs/features/")).toBe(
      `https://github.com/${REPO}/tree/main/docs/features`,
    );
  });

  it("GivenAFileNameWithHashOrQuestionMark_WhenLinked_ThenTheNameStaysWhole", () => {
    expect(fileUrl(REPO, "main", "docs/features/a#b?.md")).toBe(
      `https://github.com/${REPO}/blob/main/docs/features/a%23b%3F.md`,
    );
  });
});
