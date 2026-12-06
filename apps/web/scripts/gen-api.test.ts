// @vitest-environment node
import { describe, expect, it } from "vitest";
import { apiDocument, renderApiTypes } from "./gen-api";

describe("generated API client", () => {
  // One document, no prettier: formatting ~1.1 MB of types doubled the test's work and, beside lint
  // and typecheck in CI's one job (AI-554), pushed it past the 15 s timeout. Formatting isn't under test.
  it("GivenTheCurrentApi_WhenTypesAreGenerated_ThenEveryPathIsTyped", async () => {
    const doc = await apiDocument();
    const types = await renderApiTypes(doc);
    const paths = Object.keys(doc.paths ?? {});
    expect(paths.length).toBeGreaterThan(0);
    const missing = paths.filter((path) => !types.includes(`"${path}": {`));
    expect(missing).toEqual([]);
  });
});
