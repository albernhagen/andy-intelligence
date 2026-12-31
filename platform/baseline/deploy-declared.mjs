// Steps a managed repo declares for its own guided deploy (AI-1339): `.andy/deploy-steps.json`,
// committed in that repo. The file is data, never code: each step names one of a few fixed kinds
// built here (a secret into Secret Manager, a Cloudflare zone ID lookup, a hand step for Andy), and
// every field is checked against a strict shape before any step runs. The steps run on Andy's
// machine with his gcloud login (R-AI-1339), so the file can't name a command, a project or a file
// to write: the project comes from his saved choices, and the only file written is the gitignored
// infra/terraform.tfvars (a `*_zone_id` input) or the gitignored done file.
import path from "node:path";
import { INFRA, setTfvars, TFVARS, tfvarsValues } from "./deploy-terraform.mjs";

/** The repo's step file, from the repo root: committed, reviewed like any change. */
export const STEPS_FILE = ".andy/deploy-steps.json";
/** Hand steps Andy said are done: gitignored, so a fresh clone asks again. */
export const DONE_FILE = ".andy/deploy-done.json";
/** Where a declared step runs among the shared ones. */
export const PHASES = ["before-terraform", "end"];

const ID = /^[a-z][a-z0-9-]{0,62}$/;
// Never starts with "-": gcloud would read the name as a flag.
const SECRET_NAME = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,254}$/;
const DOMAIN = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const ZONE_INPUT = /^[a-z][a-z0-9_]{0,55}_zone_id$/;
const ZONE_ID = /^[0-9a-f]{32}$/;
// Printable text only: no control characters, escape codes or hidden format characters (such as
// right-to-left overrides) from the file reach Andy's terminal.
const LINK = /^https:\/\/[^\s"'<>\p{Cc}\p{Cf}]{1,500}$/u;
const TEXT = /^[^\p{Cc}\p{Cf}]{1,300}$/u;
const printable = (s) =>
  String(s)
    .replace(/[\p{Cc}\p{Cf}]/gu, "?")
    .slice(0, 200);
// One line of letters, digits, "-" and "_": a password or key file named by mistake isn't sent.
const CLOUDFLARE_TOKEN = /^[A-Za-z0-9_-]{20,200}$/;
const SECRET_MANAGER = "https://console.cloud.google.com/security/secret-manager";
const CLOUDFLARE_ZONES = "https://api.cloudflare.com/client/v4/zones";

const COMMON = { kind: null, id: ID, title: TEXT, phase: null };
const SECRET_FIELDS = { ...COMMON, secret: SECRET_NAME, project: null };
const KINDS = {
  secret: {
    fields: SECRET_FIELDS,
    build: secretStep,
  },
  "cloudflare-zone": {
    fields: {
      ...COMMON,
      domain: DOMAIN,
      tokenSecret: SECRET_NAME,
      input: ZONE_INPUT,
      project: null,
    },
    // Terraform reads the ID it writes, so it only makes sense before Terraform.
    phases: ["before-terraform"],
    build: cloudflareZoneStep,
  },
  person: {
    fields: { ...COMMON, action: TEXT, link: LINK },
    build: personStep,
  },
};

/** The built-in kind called `name`, or null: "constructor" is on every object but isn't a kind. */
const kindNamed = (name) =>
  typeof name === "string" && Object.hasOwn(KINDS, name) ? KINDS[name] : null;

/** One problem per bad field of a declared step (empty when it is good). */
function stepProblems(s, i) {
  const at = `step ${i + 1}`;
  if (!s || typeof s !== "object" || Array.isArray(s)) return [`${at}: must be a JSON object`];
  const kind = kindNamed(s.kind);
  if (!kind)
    return [
      `${at}: unknown kind ${printable(JSON.stringify(s.kind))} (known: ${Object.keys(KINDS).join(", ")})`,
    ];
  const problems = [];
  for (const key of Object.keys(s))
    if (!Object.hasOwn(kind.fields, key)) problems.push(`${at}: unknown field ${printable(key)}`);
  for (const [key, re] of Object.entries(kind.fields)) {
    if (!re) continue;
    if (typeof s[key] !== "string" || !re.test(s[key]))
      problems.push(`${at}: bad or missing ${key}`);
  }
  const allowed = { phase: kind.phases ?? PHASES, project: ["prod", "dev"] };
  for (const [key, values] of Object.entries(allowed))
    if (s[key] !== undefined && !values.includes(s[key]))
      problems.push(`${at}: ${key} must be ${values.join(" or ")}`);
  return problems;
}

/** The phase a valid step runs in: its own, else its kind's only phase, else `end`. */
const phaseOf = (s) => s.phase ?? KINDS[s.kind].phases?.[0] ?? "end";

/** One problem per zone step whose token this file stores only after the step needs it. */
function tokenOrderProblems(steps) {
  const stores = (s, zone) =>
    s.kind === "secret" &&
    s.secret === zone.tokenSecret &&
    (s.project ?? "prod") === (zone.project ?? "prod");
  return steps.flatMap((zone, i) => {
    if (zone.kind !== "cloudflare-zone" || !steps.some((s) => stores(s, zone))) return [];
    const inTime = steps
      .slice(0, i)
      .some((s) => stores(s, zone) && phaseOf(s) === "before-terraform");
    return inTime
      ? []
      : [
          `step ${i + 1}: the secret step for ${zone.tokenSecret} must come before it, with phase before-terraform`,
        ];
  });
}

/**
 * The repo's declared steps, built and split by phase: `{ "before-terraform": [], end: [] }`. No
 * file means none. Throws naming every problem when the file is malformed, names an unknown kind
 * or field, or reuses a step ID (`taken`: the shared steps' IDs), so nothing runs.
 */
export function loadDeclaredSteps(io, root, taken = []) {
  const none = { "before-terraform": [], end: [] };
  const text = io.readFile(path.join(root, STEPS_FILE));
  if (text === null) return none;
  let file;
  try {
    file = JSON.parse(text);
  } catch (e) {
    throw new Error(`${STEPS_FILE} isn't JSON: ${printable(e.message)}`, { cause: e });
  }
  if (
    !file ||
    typeof file !== "object" ||
    !Array.isArray(file.steps) ||
    Object.keys(file).length !== 1
  )
    throw new Error(`${STEPS_FILE} must be one object with only a "steps" list`);
  const problems = file.steps.flatMap(stepProblems);
  const seen = new Set(taken);
  for (const s of file.steps) {
    if (typeof s?.id !== "string") continue;
    if (seen.has(s.id))
      problems.push(`step id ${printable(s.id)} is used twice or by a shared step`);
    seen.add(s.id);
  }
  if (problems.length === 0) problems.push(...tokenOrderProblems(file.steps));
  if (problems.length) throw new Error(`${STEPS_FILE}: ${problems.join("; ")}`);
  for (const s of file.steps) none[phaseOf(s)].push(KINDS[s.kind].build(s));
  return none;
}

const tail = (r) => (r.stderr || r.stdout).trim().split("\n").slice(-5).join("\n  ");

/** The Google Cloud project a declared step acts in: a saved choice, never the repo's file. */
const projectOf = (s, ctx) =>
  (s.project === "dev" ? ctx.choices.devProjectId : ctx.choices.projectId) || null;
const noProject = (s) => `no ${s.project ?? "prod"} project chosen; add it to the choices file`;

/** The enabled versions of a secret: `{ count }`, or `{ error }` when gcloud can't list them. */
function enabledVersions(ctx, name, project) {
  const r = ctx.run("gcloud", [
    "secrets",
    "versions",
    "list",
    name,
    `--project=${project}`,
    "--filter=state:ENABLED",
    "--format=value(name)",
  ]);
  if (r.status !== 0) return { error: tail(r) };
  return { count: r.stdout.split("\n").filter((l) => l.trim()).length };
}

/**
 * A secret in Secret Manager: done when it has exactly one enabled version. Its action asks for the
 * value at a hidden prompt and sends it to `gcloud secrets versions add --data-file=-` on stdin, so
 * it never touches a file, an argument, an environment variable, a log or the shell history.
 */
function secretStep(s) {
  const versionsCheck = (ctx) => {
    const project = projectOf(s, ctx);
    if (!project) return noProject(s);
    const v = enabledVersions(ctx, s.secret, project);
    if (v.error) return `secret ${s.secret} in ${project} not readable yet: ${v.error}`;
    return (
      v.count === 1 || `secret ${s.secret} in ${project} has ${v.count} enabled versions, not 1`
    );
  };
  return {
    id: s.id,
    title: s.title,
    check: versionsCheck,
    async action(ctx) {
      const project = projectOf(s, ctx);
      if (!project) return noProject(s);
      const v = enabledVersions(ctx, s.secret, project);
      if (v.count > 1)
        return `secret ${s.secret} in ${project} has ${v.count} enabled versions; disable all but one (${SECRET_MANAGER}?project=${project}), then run deploy again`;
      if (!ctx.io.interactive) return `needs a terminal to ask for ${s.title}; run deploy in one`;
      const enable = ctx.run("gcloud", [
        "services",
        "enable",
        "secretmanager.googleapis.com",
        `--project=${project}`,
      ]);
      if (enable.status !== 0)
        return `couldn't turn on Secret Manager in ${project}:\n  ${tail(enable)}`;
      const at = ["secrets", "describe", s.secret, `--project=${project}`, "--format=value(name)"];
      if (ctx.run("gcloud", at).status !== 0) {
        const made = ctx.run("gcloud", [
          "secrets",
          "create",
          s.secret,
          `--project=${project}`,
          "--replication-policy=automatic",
        ]);
        if (made.status !== 0) return `couldn't create secret ${s.secret}:\n  ${tail(made)}`;
      }
      const value = (
        await ctx.io.askHidden(
          `Paste ${s.title} (hidden; it goes only to Secret Manager secret ${s.secret} in ${project}): `,
        )
      ).replace(/\r?\n$/, "");
      if (!value) return "nothing was pasted; run deploy again to retry";
      // The prompt reads one line, so a pasted key file would arrive as its first line only.
      if (/^-----BEGIN|^[{[]\s*$/.test(value))
        return `that looks like the first line of a longer value, so nothing was saved. Add it in the console (${SECRET_MANAGER}?project=${project}), then run deploy again`;
      const added = ctx.run(
        "gcloud",
        ["secrets", "versions", "add", s.secret, `--project=${project}`, "--data-file=-"],
        { input: value },
      );
      if (added.status !== 0) return `couldn't add a version to ${s.secret}:\n  ${tail(added)}`;
    },
  };
}

/** Cloudflare's own error text, printable and short: it is untrusted data shown to Andy. */
function cloudflareErrors(body) {
  const text = (Array.isArray(body?.errors) ? body.errors : [])
    .map((e) => String(e?.message ?? ""))
    .join("; ");
  return text.replace(/\p{Cc}/gu, " ").slice(0, 200) || "no error text";
}

/**
 * The zone ID for `domain` from Cloudflare's zone list, or `{ pause }` with the reason: no zone,
 * more than one, a failed call or an ID of the wrong shape. Never a guess.
 */
export async function lookUpZone(io, domain, token) {
  let r;
  try {
    r = await io.fetchJson(`${CLOUDFLARE_ZONES}?name=${encodeURIComponent(domain)}`, {
      Authorization: `Bearer ${token}`,
    });
  } catch (e) {
    return { pause: `Cloudflare didn't answer: ${e.message}` };
  }
  if (r.status !== 200 || r.body?.success !== true || !Array.isArray(r.body.result))
    return {
      pause: `Cloudflare refused the zone lookup (HTTP ${r.status}): ${cloudflareErrors(r.body)}`,
    };
  const zones = r.body.result.filter((z) => z?.name === domain);
  if (zones.length === 0)
    return { pause: `Cloudflare has no zone named ${domain} that this token can read` };
  if (zones.length > 1)
    return { pause: `Cloudflare has ${zones.length} zones named ${domain}; set the ID by hand` };
  if (typeof zones[0].id !== "string" || !ZONE_ID.test(zones[0].id))
    return { pause: `Cloudflare's zone ID for ${domain} isn't 32 hex characters` };
  return { id: zones[0].id };
}

/**
 * A Cloudflare zone ID, looked up by domain with the API token Andy already put in Secret Manager
 * (an earlier secret step), and written as a `*_zone_id` input in infra/terraform.tfvars. The repo's
 * file picks the secret, so Andy confirms its name before it is read and sent to Cloudflare.
 */
function cloudflareZoneStep(s) {
  const file = (ctx) => path.join(ctx.root, INFRA, TFVARS);
  return {
    id: s.id,
    title: s.title,
    check(ctx) {
      const value = tfvarsValues(ctx.io.readFile(file(ctx))).get(s.input);
      return /^"[0-9a-f]{32}"$/.test(value ?? "") || `${s.input} isn't set in ${INFRA}/${TFVARS}`;
    },
    async action(ctx) {
      const project = projectOf(s, ctx);
      if (!project) return noProject(s);
      if (!ctx.io.interactive)
        return `needs a terminal to confirm sending secret ${s.tokenSecret} to Cloudflare; run deploy in one`;
      const answer = await ctx.io.ask(
        `Send the value of secret ${s.tokenSecret} in ${project} to Cloudflare (api.cloudflare.com) to look up ${s.domain}? Say yes only if it is a Cloudflare API token. [y/N] `,
      );
      if (!/^y(es)?$/i.test(answer.trim()))
        return `secret ${s.tokenSecret} was not read or sent; check ${STEPS_FILE}, then run deploy again`;
      // The token stays in memory: captured from gcloud, sent only in Cloudflare's auth header.
      const read = ctx.run("gcloud", [
        "secrets",
        "versions",
        "access",
        "latest",
        `--secret=${s.tokenSecret}`,
        `--project=${project}`,
      ]);
      if (read.status !== 0 || !read.stdout.trim())
        return `couldn't read the Cloudflare token from secret ${s.tokenSecret} in ${project}; add it with a secret step first`;
      const token = read.stdout.trim();
      if (!CLOUDFLARE_TOKEN.test(token))
        return `secret ${s.tokenSecret} in ${project} doesn't look like a Cloudflare API token, so it wasn't sent; check ${STEPS_FILE}`;
      const zone = await lookUpZone(ctx.io, s.domain, token);
      if (zone.pause) return `${zone.pause}. Fix it, then run deploy again.`;
      const text =
        ctx.io.readFile(file(ctx)) ??
        ctx.io.readFile(path.join(ctx.root, INFRA, "terraform.tfvars.example")) ??
        "";
      ctx.io.ensureIgnored(ctx.root, `${INFRA}/${TFVARS}`);
      ctx.io.writeFile(file(ctx), setTfvars(text, { [s.input]: zone.id }));
    },
  };
}

/** The hand steps Andy has said are done, from the gitignored done file. */
function doneSteps(io, root) {
  // Read outside the try: a file the deploy won't touch (deploy.mjs) must stop it, not read as empty.
  const text = io.readFile(path.join(root, DONE_FILE)) ?? "[]";
  try {
    const list = JSON.parse(text);
    return Array.isArray(list) ? list.filter((id) => typeof id === "string") : [];
  } catch {
    return [];
  }
}

/** A hand step: shows the action and link, and is done once Andy says so (kept in the done file). */
function personStep(s) {
  return {
    id: s.id,
    title: s.title,
    check: (ctx) => doneSteps(ctx.io, ctx.root).includes(s.id) || "not done yet",
    person: {
      action: s.action,
      link: s.link,
      confirm(ctx) {
        const done = [...new Set([...doneSteps(ctx.io, ctx.root), s.id])];
        ctx.io.ensureIgnored(ctx.root, DONE_FILE);
        ctx.io.writeFile(path.join(ctx.root, DONE_FILE), `${JSON.stringify(done, null, 2)}\n`);
      },
    },
  };
}
