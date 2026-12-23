import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { FileProposal, InMemoryCodeHost, InMemoryWorkTracker } from "@andy/contracts";
import { describe, expect, it } from "vitest";
import {
  ESLINT_CONFIG_PATH,
  EslintLayersService,
  LAYERS_PRS_PER_HOUR,
  eslintLayersState,
  withProposedLayers,
} from "./eslint-layers";
import { parseReleaseNote } from "./release-note";

const STARTER = readFileSync(
  resolve(
    dirname(fileURLToPath(import.meta.url)),
    "../../../template/starter/eslint.config.js.template",
  ),
  "utf8",
);
const LAYERS = [
  {
    files: ["src/domain/**"],
    forbid: ["src/adapters/**", "src/server.ts"],
    message: "domain sees ports only",
  },
  {
    files: ["src/adapters/**"],
    ignores: ["src/adapters/**/*.test.ts"],
    forbid: ["src/server.ts"],
    message: "adapters don't import entry points",
  },
];
const NAMED = STARTER.replace(
  "layers: []",
  'layers: [{ files: ["src/a/**"], forbid: ["src/b/**"], message: "m" }]',
);

describe("eslintLayersState", () => {
  it("GivenTheStarterConfig_WhenRead_ThenItsLayersAreEmpty", () => {
    expect(eslintLayersState(STARTER)).toBe("empty");
  });

  it("GivenOneNamedLayer_WhenRead_ThenNamed", () => {
    expect(eslintLayersState(NAMED)).toBe("named");
  });

  it("GivenNoStrictPresetOrNoLayersKey_WhenRead_ThenNothingIsGuessed", () => {
    expect(eslintLayersState("export default [{ rules: {} }];")).toBe("no_preset");
    expect(eslintLayersState(STARTER.replace("    layers: [],\n", ""))).toBe("unclear");
    expect(eslintLayersState(`${STARTER}\n// layers: []\n`)).toBe("unclear");
  });
});

describe("withProposedLayers", () => {
  it("GivenTheStarterConfig_WhenFilled_ThenOnlyTheLayersOptionChanges", () => {
    const next = withProposedLayers(STARTER, LAYERS)!;
    expect(next).toContain(
      [
        "    layers: [",
        "      {",
        '        files: ["src/domain/**"],',
        '        forbid: ["src/adapters/**", "src/server.ts"],',
        '        message: "domain sees ports only",',
        "      },",
        "      {",
        '        files: ["src/adapters/**"],',
        '        ignores: ["src/adapters/**/*.test.ts"],',
        '        forbid: ["src/server.ts"],',
        '        message: "adapters don\'t import entry points",',
        "      },",
        "    ],",
      ].join("\n"),
    );
    const [before, after] = STARTER.split("layers: []");
    expect(next.startsWith(before!)).toBe(true);
    expect(next.endsWith(after!)).toBe(true);
    expect(eslintLayersState(next)).toBe("named");
  });

  it("GivenANamedLayerOrNoLayers_WhenFilled_ThenNull", () => {
    expect(withProposedLayers(NAMED, LAYERS)).toBeNull();
    expect(withProposedLayers(STARTER, [])).toBeNull();
  });
});

describe("EslintLayersService", () => {
  const REPO = "albernhagen/trail-log";
  const T0 = new Date("2026-12-21T08:00:00.000Z");

  const setup = async (config: string | null = STARTER) => {
    const tracker = new InMemoryWorkTracker();
    const host = new InMemoryCodeHost([
      { fullName: REPO, defaultBranch: "main", private: false, url: `https://github.com/${REPO}` },
    ]);
    if (config !== null) host.files.set(ESLINT_CONFIG_PATH, config);
    const project = await tracker.createProject({ name: "Trail log", key: "TRL", repos: [REPO] });
    let n = 0;
    const service = new EslintLayersService(
      tracker,
      host,
      () => T0,
      () => `tail000${++n}`,
    );
    return { host, project, service, tracker };
  };

  it("GivenEmptyLayers_WhenProposed_ThenTheAppOpensOnePrWithTheEntries", async () => {
    const { host, project, service } = await setup();
    const result = await service.propose(project.id, LAYERS);
    expect(result).toMatchObject({ status: "opened" });
    const { proposal } = host.proposals[0]!;
    expect(proposal.path).toBe(ESLINT_CONFIG_PATH);
    // `architecture/` is on the review agents' App-branch allowlist (agent-review-prepare).
    expect(proposal.branch).toBe(
      `architecture/eslint-layers-${project.id}-20261221080000-tail0001`,
    );
    expect(proposal.title).toBe("TRL: ESLint layers from the architecture doc");
    expect(proposal.content).toBe(withProposedLayers(STARTER, LAYERS));
    expect(() => FileProposal.parse(proposal)).not.toThrow();
    expect(parseReleaseNote(proposal.body).problems).toEqual([]);
  });

  it("GivenALayersPrAlreadyOpen_WhenProposedAgain_ThenNoSecondPr", async () => {
    const { host, project, service } = await setup();
    await service.propose(project.id, LAYERS);
    const again = await service.propose(project.id, LAYERS);
    expect(again).toEqual({ status: "skipped", reason: "layers PR #1000 is already open" });
    expect(host.proposals).toHaveLength(1);
  });

  it("GivenANamedLayerOrNoConfig_WhenProposed_ThenNoPr", async () => {
    for (const config of [NAMED, null]) {
      const { host, project, service } = await setup(config);
      expect((await service.propose(project.id, LAYERS)).status).toBe("skipped");
      expect(host.proposals).toHaveLength(0);
    }
  });

  it("GivenTheHostFailsOrTheAppIsMissing_WhenProposed_ThenFailedWithoutThrowing", async () => {
    const { host, project, service, tracker } = await setup();
    host.failPropose = new Error("GitHub 502");
    expect(await service.propose(project.id, LAYERS)).toEqual({
      status: "failed",
      reason: "GitHub 502",
    });
    const offline = new EslintLayersService(tracker, null, () => T0);
    expect((await offline.propose(project.id, LAYERS)).status).toBe("failed");
    const other = await tracker.createProject({
      name: "Other",
      key: "OTH",
      repos: ["albernhagen/missing"],
    });
    expect(await service.propose(other.id, LAYERS)).toEqual({
      status: "failed",
      reason: "the App isn't installed on albernhagen/missing",
    });
  });

  it("GivenTheHourlyCapReached_WhenProposed_ThenFailedAndNoPr", async () => {
    const tracker = new InMemoryWorkTracker();
    const repos = Array.from({ length: LAYERS_PRS_PER_HOUR + 1 }, (_, i) => `albernhagen/r${i}`);
    const host = new InMemoryCodeHost(
      repos.map((fullName) => ({
        fullName,
        defaultBranch: "main",
        private: false,
        url: `https://github.com/${fullName}`,
      })),
    );
    host.files.set(ESLINT_CONFIG_PATH, STARTER);
    const service = new EslintLayersService(tracker, host, () => T0);
    const results = [];
    for (const [i, repo] of repos.entries()) {
      const p = await tracker.createProject({ name: `P${i}`, key: `P${i}`, repos: [repo] });
      results.push(await service.propose(p.id, LAYERS));
    }
    expect(results.at(-1)).toEqual({
      status: "failed",
      reason: `at most ${LAYERS_PRS_PER_HOUR} layers PRs an hour`,
    });
    expect(host.proposals).toHaveLength(LAYERS_PRS_PER_HOUR);
  });
});
