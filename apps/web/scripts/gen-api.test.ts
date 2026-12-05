// @vitest-environment node
import { describe, expect, it } from "vitest";
import { apiDocument, generateApiTypes } from "./gen-api";

describe("generated API client", () => {
  // One document for both (it was built twice), and room for CI's 4 cores running lint,
  // typecheck and tests side by side (AI-554): it took 7–9 s there, then passed 15 s on main.
  it(
    "GivenTheCurrentApi_WhenTypesAreGenerated_ThenEveryPathIsTyped",
    { timeout: 60_000 },
    async () => {
      const doc = await apiDocument();
      const types = await generateApiTypes(doc);
      const paths = Object.keys(doc.paths ?? {});
      expect(paths.length).toBeGreaterThan(0);
      for (const path of paths) expect(types).toContain(`"${path}": {`);
    },
  );
});
