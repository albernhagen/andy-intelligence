import { describe, expect, it } from "vitest";
import { shardOf, testsOf } from "./e2e-shard.mjs";

const listing = {
  suites: [
    {
      title: "a.spec.ts",
      file: "a.spec.ts",
      specs: [
        { title: "one", tests: [{}] },
        { title: "two", tests: [{}] },
      ],
      suites: [{ title: "group", specs: [{ title: "three", tests: [{}] }] }],
    },
    { title: "b.spec.ts", file: "b.spec.ts", specs: [{ title: "four", tests: [{}] }] },
  ],
};

describe("testsOf", () => {
  it("lists every test as file › titles, in order", () => {
    expect(testsOf(listing)).toEqual([
      "a.spec.ts › one",
      "a.spec.ts › two",
      "a.spec.ts › group › three",
      "b.spec.ts › four",
    ]);
  });

  it("refuses a title a test list can't name", () => {
    const bad = { suites: [{ file: "a.spec.ts", specs: [{ title: "x › y", tests: [{}] }] }] };
    expect(() => testsOf(bad)).toThrow(/can't name/);
  });
});

describe("shardOf", () => {
  const tests = ["t0", "t1", "t2", "t3", "t4", "t5", "t6"];

  it("deals the tests out in turn", () => {
    expect(shardOf(tests, 1, 3)).toEqual(["t0", "t3", "t6"]);
    expect(shardOf(tests, 2, 3)).toEqual(["t1", "t4"]);
    expect(shardOf(tests, 3, 3)).toEqual(["t2", "t5"]);
  });

  it("covers every test exactly once", () => {
    const all = [1, 2, 3, 4].flatMap((i) => shardOf(tests, i, 4));
    expect(all.sort()).toEqual([...tests].sort());
  });

  it("refuses a shard out of range", () => {
    expect(() => shardOf(tests, 0, 4)).toThrow(/bad shard/);
    expect(() => shardOf(tests, 5, 4)).toThrow(/bad shard/);
  });
});
