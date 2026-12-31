import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  LIVE_CHECK_LIMITS,
  LiveCheckOutput,
  LiveCheckReadKind,
  LiveCheckResult,
} from "./live-check";

const read = (name: string) =>
  JSON.parse(
    readFileSync(new URL(`../../../../platform/procedures/${name}`, import.meta.url), "utf8"),
  );

describe("live check schemas", () => {
  it("GivenTheTasksSchemaFile_WhenCompared_ThenItMatchesTheControlPlanesCheck", () => {
    const { properties: p } = read("live-check.schema.json");
    const item = p.criteria.items.properties;
    expect(Object.keys(p).sort()).toEqual(Object.keys(LiveCheckOutput.shape).sort());
    expect(p.summary.maxLength).toBe(LIVE_CHECK_LIMITS.summary);
    expect(p.criteria.maxItems).toBe(LIVE_CHECK_LIMITS.criteria);
    expect(item.result.enum).toEqual(LiveCheckResult.options);
    expect(item.quote.maxLength).toBe(LIVE_CHECK_LIMITS.quote);
    expect(item.missing.maxLength).toBe(LIVE_CHECK_LIMITS.missing);
    const shape = LiveCheckOutput.shape.criteria.element.shape;
    expect(Object.keys(item).sort()).toEqual(Object.keys(shape).sort());
  });

  it("GivenTheTasksSchemaFile_WhenPassedAsAShellArgument_ThenItHasNoSingleQuote", () => {
    // The workflow wraps the schema in single quotes inside claude_args.
    expect(JSON.stringify(read("live-check.schema.json"))).not.toContain("'");
  });

  it("GivenRefinesSchemaFile_WhenCompared_ThenItsReadsMatchTheTicketField", () => {
    const { reads } = read("refine.schema.json").properties.liveCheck.properties;
    expect(reads.maxItems).toBe(LIVE_CHECK_LIMITS.reads);
    expect(reads.items.properties.kind.enum).toEqual(LiveCheckReadKind.options);
    expect(reads.items.required).toEqual(["kind", "project", "id"]);
  });
});
