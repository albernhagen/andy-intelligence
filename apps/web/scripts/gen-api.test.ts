// @vitest-environment node
import { describe, expect, it } from "vitest";
import { apiDocument, generateApiTypes } from "./gen-api";

// Builds the whole API's document: ~5 s alone, past 15 s when the one-job CI (AI-554) runs every
// package's tests at once, so it gets its own budget.
const BUILDS_THE_API_MS = 60_000;

describe("generated API client", () => {
  it(
    "GivenTheCurrentApi_WhenTypesAreGenerated_ThenEveryPathIsTyped",
    { timeout: BUILDS_THE_API_MS },
    async () => {
      const [doc, types] = await Promise.all([apiDocument(), generateApiTypes()]);
      const paths = Object.keys(doc.paths ?? {});
      expect(paths.length).toBeGreaterThan(0);
      for (const path of paths) expect(types).toContain(`"${path}": {`);
    },
  );
});
