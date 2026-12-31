import { describe, expect, it } from "vitest";
import { DONE_FILE, loadDeclaredSteps, lookUpZone, STEPS_FILE } from "./deploy-declared.mjs";
import { DEPLOY_STEPS, deploySteps, runSteps } from "./deploy.mjs";

const ROOT = "/repo";
const CHOICES = { projectId: "medi-prod", region: "us-central1" };
const ZONE = "0123456789abcdef0123456789abcdef";
const TFVARS = `${ROOT}/infra/terraform.tfvars`;
const LIST =
  "gcloud secrets versions list resend-key --project=medi-prod --filter=state:ENABLED --format=value(name)";
const ADD = "gcloud secrets versions add resend-key --project=medi-prod --data-file=-";
const ACCESS = "gcloud secrets versions access latest --secret=cf-token --project=medi-prod";

/**
 * A fake `io`: `tools` maps a command line to its result (or a function of the call count);
 * `files` is the disk; `hidden` what Andy pastes; `zones` Cloudflare's answer.
 */
function fakeIo({
  tools = {},
  files = {},
  hidden = [],
  answers = [],
  zones,
  interactive = true,
} = {}) {
  const out = [];
  const calls = [];
  const fetches = [];
  const counts = {};
  const io = {
    interactive,
    exec: (cmd, args, opts = {}) => {
      const line = [cmd, ...args].join(" ");
      calls.push({ line, ...opts });
      counts[line] = (counts[line] ?? 0) + 1;
      const r = tools[line];
      return {
        status: 0,
        stdout: "",
        stderr: "",
        ...(typeof r === "function" ? r(counts[line]) : r),
      };
    },
    ask: async () => answers.shift() ?? "q",
    askHidden: async (q) => {
      out.push(q);
      return hidden.shift() ?? "";
    },
    fetchJson: async (url, headers) => {
      fetches.push({ url, headers });
      if (zones instanceof Error) throw zones;
      return zones;
    },
    log: (s) => out.push(s),
    error: (s) => out.push(`ERROR ${s}`),
    readFile: (f) => files[f] ?? null,
    writeFile: (f, text) => {
      files[f] = text;
    },
    ensureIgnored: () => {},
  };
  return { io, out, calls, fetches, files, text: () => out.join("\n") };
}

const stepFile = (...steps) => ({ [`${ROOT}/${STEPS_FILE}`]: JSON.stringify({ steps }) });
const secret = {
  kind: "secret",
  id: "resend-key",
  title: "the Resend API key",
  secret: "resend-key",
};
const zone = {
  kind: "cloudflare-zone",
  id: "cf-zone",
  title: "Look up the Cloudflare zone",
  domain: "medi.example",
  tokenSecret: "cf-token",
  input: "cloudflare_zone_id",
  phase: "before-terraform",
};
const person = {
  kind: "person",
  id: "invite",
  title: "Invite the users",
  action: "Invite the first users in Firebase",
  link: "https://console.firebase.google.com",
};
const load = (f) =>
  loadDeclaredSteps(
    f.io,
    ROOT,
    DEPLOY_STEPS.map((s) => s.id),
  );

describe("loadDeclaredSteps", () => {
  it("GivenNoStepFile_WhenLoaded_ThenNoSteps", () => {
    expect(load(fakeIo())).toEqual({ "before-terraform": [], end: [] });
  });

  it("GivenDeclaredSteps_WhenOrdered_ThenEachPhaseRunsInItsPlaceAmongTheSharedSteps", () => {
    const declared = load(fakeIo({ files: stepFile(secret, zone, person) }));
    const ids = deploySteps(declared).map((s) => s.id);
    expect(ids.indexOf("cf-zone")).toBe(ids.indexOf("tfvars-values") - 1);
    expect(ids.indexOf("cf-zone")).toBeGreaterThan(ids.indexOf("state-bucket"));
    expect(ids.slice(-3)).toEqual(["resend-key", "invite", "github-apply"]);
  });

  it("GivenAZoneStepWithNoPhase_WhenLoaded_ThenItRunsBeforeTerraformAfterItsToken", () => {
    const { phase, ...noPhase } = zone;
    const token = { ...secret, secret: "cf-token", phase };
    const ids = load(fakeIo({ files: stepFile(token, noPhase) }))["before-terraform"].map(
      (s) => s.id,
    );
    expect(ids).toEqual(["resend-key", "cf-zone"]);
  });

  it.each([
    ["not JSON", "{", "isn't JSON"],
    ["no steps list", JSON.stringify({ step: [] }), 'only a "steps" list'],
    [
      "an unknown kind",
      JSON.stringify({ steps: [{ kind: "shell", id: "x" }] }),
      'unknown kind "shell"',
    ],
    [
      "a built-in property name as its kind",
      JSON.stringify({ steps: [{ "x\u001b[8m": 1, kind: "constructor" }] }),
      'unknown kind "constructor"',
    ],
    [
      "a list as its kind",
      JSON.stringify({ steps: [{ ...secret, kind: ["secret"] }] }),
      'unknown kind ["secret"]',
    ],
    [
      "a built-in property name as a field",
      JSON.stringify({ steps: [{ ...secret, toString: "x" }] }),
      "unknown field toString",
    ],
    [
      "an unknown field",
      JSON.stringify({ steps: [{ ...secret, command: "rm" }] }),
      "unknown field command",
    ],
    [
      "a bad secret name",
      JSON.stringify({ steps: [{ ...secret, secret: "a b" }] }),
      "bad or missing secret",
    ],
    [
      "a secret name gcloud would read as a flag",
      JSON.stringify({ steps: [{ ...secret, secret: "--log-http" }] }),
      "bad or missing secret",
    ],
    [
      "a token secret gcloud would read as a flag",
      JSON.stringify({ steps: [{ ...zone, tokenSecret: "-q" }] }),
      "bad or missing tokenSecret",
    ],
    [
      "a zone lookup after Terraform",
      JSON.stringify({ steps: [{ ...zone, phase: "end" }] }),
      "phase must be before-terraform",
    ],
    [
      "the token's secret step at the end",
      JSON.stringify({ steps: [{ ...secret, secret: "cf-token" }, zone] }),
      "step 2: the secret step for cf-token must come before it",
    ],
    [
      "the token's secret step after the lookup",
      JSON.stringify({
        steps: [zone, { ...secret, secret: "cf-token", phase: "before-terraform" }],
      }),
      "step 1: the secret step for cf-token must come before it",
    ],
    [
      "an input not *_zone_id",
      JSON.stringify({ steps: [{ ...zone, input: "prod_project_id" }] }),
      "bad or missing input",
    ],
    [
      "a plain-http link",
      JSON.stringify({ steps: [{ ...person, link: "http://x.test" }] }),
      "bad or missing link",
    ],
    [
      "a control character",
      JSON.stringify({ steps: [{ ...person, title: "a\u001b[2J" }] }),
      "bad or missing title",
    ],
    [
      "an escape code in a link",
      JSON.stringify({ steps: [{ ...person, link: "https://x.test/\u001b[8m" }] }),
      "bad or missing link",
    ],
    [
      "a right-to-left override",
      JSON.stringify({ steps: [{ ...person, action: "a\u202eb" }] }),
      "bad or missing action",
    ],
    [
      "an escape code in a field name",
      JSON.stringify({ steps: [{ ...secret, "x\u001b[8m": 1 }] }),
      "unknown field x?[8m",
    ],
    [
      "an unknown phase",
      JSON.stringify({ steps: [{ ...secret, phase: "first" }] }),
      "phase must be",
    ],
    [
      "a shared step ID",
      JSON.stringify({ steps: [{ ...secret, id: "tfvars-values" }] }),
      "used twice",
    ],
  ])("GivenAStepFileWith%s_WhenLoaded_ThenThrowsNamingIt", (_, text, message) => {
    const f = fakeIo({ files: { [`${ROOT}/${STEPS_FILE}`]: text } });
    expect(() => load(f)).toThrow(message);
  });
});

describe("secret step", () => {
  const steps = (f) => load(f).end;

  it("GivenNoVersion_WhenRun_ThenCreatesTheSecretAndSendsTheHiddenValueOnStdinOnly", async () => {
    const f = fakeIo({
      files: stepFile(secret),
      hidden: ["re_live_value\n"],
      tools: {
        [LIST]: (n) => (n < 3 ? { status: 1, stderr: "NOT_FOUND" } : { stdout: "1\n" }),
        "gcloud secrets describe resend-key --project=medi-prod --format=value(name)": {
          status: 1,
        },
      },
    });
    expect(await runSteps(steps(f), { root: ROOT, choices: CHOICES }, f.io)).toBe(0);
    const lines = f.calls.map((c) => c.line);
    expect(lines).toContain(
      "gcloud secrets create resend-key --project=medi-prod --replication-policy=automatic",
    );
    const add = f.calls.find((c) => c.line === ADD);
    expect(add.input).toBe("re_live_value");
    // The value is never an argument, a log line or a file.
    expect(f.calls.filter((c) => c.line.includes("re_live_value"))).toEqual([]);
    expect(f.text()).not.toContain("re_live_value");
    expect(JSON.stringify(f.files)).not.toContain("re_live_value");
    expect(f.text()).toContain(
      "hidden; it goes only to Secret Manager secret resend-key in medi-prod",
    );
  });

  it("GivenOneEnabledVersion_WhenRunAgain_ThenSkippedWithoutAsking", async () => {
    const f = fakeIo({ files: stepFile(secret), tools: { [LIST]: { stdout: "1\n" } } });
    expect(await runSteps(steps(f), { root: ROOT, choices: CHOICES }, f.io)).toBe(0);
    expect(f.text()).toContain("already done");
    expect(f.calls.map((c) => c.line)).toEqual([LIST]);
  });

  it("GivenTwoEnabledVersionsAfterTheAdd_WhenChecked_ThenStopsWithTheCount", async () => {
    const f = fakeIo({
      files: stepFile(secret),
      hidden: ["value"],
      tools: { [LIST]: (n) => (n < 3 ? { stdout: "" } : { stdout: "1\n2\n" }) },
    });
    expect(await runSteps(steps(f), { root: ROOT, choices: CHOICES }, f.io)).toBe(1);
    expect(f.text()).toContain("has 2 enabled versions, not 1");
  });

  it("GivenTwoEnabledVersionsBefore_WhenRun_ThenAddsNothingAndSaysToDisableOne", async () => {
    const f = fakeIo({ files: stepFile(secret), tools: { [LIST]: { stdout: "1\n2\n" } } });
    expect(await runSteps(steps(f), { root: ROOT, choices: CHOICES }, f.io)).toBe(1);
    expect(f.text()).toContain("disable all but one");
    expect(f.calls.some((c) => c.line === ADD)).toBe(false);
  });

  it("GivenNoTerminalOrAnEmptyPaste_WhenRun_ThenStopsWithoutAdding", async () => {
    for (const opts of [{ interactive: false }, { hidden: [""] }]) {
      const f = fakeIo({ files: stepFile(secret), tools: { [LIST]: { stdout: "" } }, ...opts });
      expect(await runSteps(steps(f), { root: ROOT, choices: CHOICES }, f.io)).toBe(1);
      expect(f.calls.some((c) => c.line === ADD)).toBe(false);
    }
  });

  it.each(["-----BEGIN PRIVATE KEY-----", "{"])(
    "GivenTheFirstLineOfALongerValue%s_WhenPasted_ThenNothingIsSaved",
    async (line) => {
      const f = fakeIo({
        files: stepFile(secret),
        hidden: [line],
        tools: { [LIST]: { stdout: "" } },
      });
      expect(await runSteps(steps(f), { root: ROOT, choices: CHOICES }, f.io)).toBe(1);
      expect(f.text()).toContain("first line of a longer value");
      expect(f.calls.some((c) => c.line === ADD)).toBe(false);
    },
  );

  it("GivenADevSecretAndNoDevProject_WhenChecked_ThenStopsSayingSo", async () => {
    const f = fakeIo({ files: stepFile({ ...secret, project: "dev" }) });
    expect(await runSteps(steps(f), { root: ROOT, choices: CHOICES }, f.io)).toBe(1);
    expect(f.text()).toContain("no dev project chosen");
  });
});

describe("cloudflare-zone step", () => {
  const run = async (f) =>
    runSteps(load(f)["before-terraform"], { root: ROOT, choices: CHOICES }, f.io);
  const token = { [ACCESS]: { stdout: "cf-token-value-0123456789\n" } };
  const ok = (...result) => ({ status: 200, body: { success: true, result } });

  it("GivenOneZone_WhenRun_ThenLooksItUpWithTheStoredTokenAndWritesTfvars", async () => {
    const f = fakeIo({
      files: { ...stepFile(zone), [TFVARS]: 'region = "us-central1"\n' },
      tools: token,
      answers: ["y"],
      zones: ok({ id: ZONE, name: "medi.example" }),
    });
    expect(await run(f)).toBe(0);
    expect(f.fetches).toEqual([
      {
        url: "https://api.cloudflare.com/client/v4/zones?name=medi.example",
        headers: { Authorization: "Bearer cf-token-value-0123456789" },
      },
    ]);
    expect(f.files[TFVARS]).toBe(`region = "us-central1"\ncloudflare_zone_id = "${ZONE}"\n`);
    expect(f.text()).not.toContain("cf-token-value-0123456789");
  });

  it("GivenTheZoneIdIsSet_WhenRunAgain_ThenSkippedWithoutALookup", async () => {
    const f = fakeIo({
      files: { ...stepFile(zone), [TFVARS]: `cloudflare_zone_id = "${ZONE}"\n` },
    });
    expect(await run(f)).toBe(0);
    expect(f.fetches).toEqual([]);
  });

  it.each([
    ["no zone", ok(), "no zone named medi.example"],
    [
      "two zones",
      ok({ id: ZONE, name: "medi.example" }, { id: ZONE, name: "medi.example" }),
      "2 zones",
    ],
    [
      "a refused call",
      { status: 403, body: { success: false, errors: [{ message: "bad token" }] } },
      "HTTP 403): bad token",
    ],
    ["a network error", new Error("ETIMEDOUT"), "didn't answer: ETIMEDOUT"],
  ])(
    "GivenCloudflareReturns%s_WhenRun_ThenPausesWithTheReasonAndWritesNothing",
    async (_, zones, reason) => {
      const f = fakeIo({ files: stepFile(zone), tools: token, zones, answers: ["yes"] });
      expect(await run(f)).toBe(1);
      expect(f.text()).toContain(reason);
      expect(f.files[TFVARS]).toBeUndefined();
    },
  );

  it("GivenNoStoredToken_WhenRun_ThenPausesWithoutCallingCloudflare", async () => {
    const f = fakeIo({
      files: stepFile(zone),
      tools: { [ACCESS]: { status: 1 } },
      answers: ["y"],
    });
    expect(await run(f)).toBe(1);
    expect(f.text()).toContain("couldn't read the Cloudflare token from secret cf-token");
    expect(f.fetches).toEqual([]);
  });

  it.each([
    ["Enter", { answers: [""] }, "was not read or sent"],
    ["no", { answers: ["n"] }, "was not read or sent"],
    ["no terminal", { interactive: false }, "needs a terminal to confirm"],
  ])("GivenAndyAnswers%s_WhenAskedToSendTheSecret_ThenItIsNeverRead", async (_, opts, reason) => {
    const f = fakeIo({ files: stepFile(zone), tools: token, ...opts });
    expect(await run(f)).toBe(1);
    expect(f.text()).toContain(reason);
    expect(f.calls.some((c) => c.line === ACCESS)).toBe(false);
    expect(f.fetches).toEqual([]);
  });

  it.each(["p@ss word!", "-----BEGIN KEY-----\nabcdefghijklmnopqrstuvwxyz\n"])(
    "GivenASecretThatIsNotAToken_WhenConfirmed_ThenItIsNeitherSentNorPrinted",
    async (value) => {
      const f = fakeIo({
        files: stepFile(zone),
        tools: { [ACCESS]: { stdout: value } },
        answers: ["y"],
      });
      expect(await run(f)).toBe(1);
      expect(f.fetches).toEqual([]);
      expect(f.text()).toContain("doesn't look like a Cloudflare API token");
      expect(f.text()).not.toContain(value.trim());
    },
  );

  it("GivenAnIdOfTheWrongShape_WhenLookedUp_ThenPaused", async () => {
    const f = fakeIo({ zones: ok({ id: "../x", name: "medi.example" }) });
    expect(await lookUpZone(f.io, "medi.example", "t")).toEqual({
      pause: "Cloudflare's zone ID for medi.example isn't 32 hex characters",
    });
  });
});

describe("person step", () => {
  it("GivenAHandStep_WhenAndySaysDone_ThenRecordedAndSkippedNextRun", async () => {
    const f = fakeIo({ files: stepFile(person), answers: [""] });
    expect(await runSteps(load(f).end, { root: ROOT, choices: CHOICES }, f.io)).toBe(0);
    expect(f.text()).toContain("Your turn: Invite the first users in Firebase");
    expect(f.text()).toContain("then press Enter to mark it done");
    expect(f.text()).not.toContain("Not done yet");
    expect(JSON.parse(f.files[`${ROOT}/${DONE_FILE}`])).toEqual(["invite"]);
    const again = fakeIo({ files: f.files });
    expect(await runSteps(load(again).end, { root: ROOT, choices: CHOICES }, again.io)).toBe(0);
    expect(again.text()).toContain("already done");
  });

  it("GivenAHandStepAndQ_WhenAsked_ThenNotRecorded", async () => {
    const f = fakeIo({ files: stepFile(person), answers: ["q"] });
    expect(await runSteps(load(f).end, { root: ROOT, choices: CHOICES }, f.io)).toBe(1);
    expect(f.files[`${ROOT}/${DONE_FILE}`]).toBeUndefined();
  });
});
