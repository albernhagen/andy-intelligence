// Project baseline GitHub config (ADR-0031, ADR-0038): read, diff and apply each section of
// platform/baseline/github/*.json. `gh(method, path, body?)` returns { status, data }; it is the
// only I/O, so tests pass a fake.

/** A live value the token can't see (the API leaves it out without admin access). */
export const UNREADABLE = "unreadable (needs admin)";

/** Thrown when a read is refused (needs admin) rather than answered. */
export class Unreadable extends Error {}

function ok(res, what) {
  if (res.status === 401 || res.status === 403) throw new Unreadable(`${what}: HTTP ${res.status}`);
  if (res.status >= 400) throw new Error(`${what}: HTTP ${res.status} ${JSON.stringify(res.data)}`);
  return res.data;
}

/**
 * Leaf-level differences where `want` isn't matched by `have`. Objects compare as subsets (extra
 * live fields are ignored); arrays compare element by element and must have the same length.
 */
export function diffValues(want, have, path = "") {
  if (have === undefined) return [{ setting: path, want, have: UNREADABLE }];
  if (Array.isArray(want)) {
    if (!Array.isArray(have) || have.length !== want.length) return [{ setting: path, want, have }];
    return want.flatMap((w, i) => diffValues(w, have[i], `${path}[${i}]`));
  }
  if (want !== null && typeof want === "object") {
    if (have === null || typeof have !== "object") return [{ setting: path, want, have }];
    return Object.keys(want).flatMap((k) =>
      diffValues(want[k], have[k], path ? `${path}.${k}` : k),
    );
  }
  return want === have ? [] : [{ setting: path, want, have }];
}

/** Sorts rules and their lists so a ruleset compares regardless of API ordering. */
export function normalizeRuleset(r) {
  const byKey = (k) => (a, b) => String(a[k]).localeCompare(String(b[k]));
  const rules = [...(r.rules ?? [])]
    .map((rule) => {
      const p = rule.parameters;
      if (rule.type === "required_status_checks" && p) {
        const checks = [...p.required_status_checks].sort(byKey("context"));
        return { ...rule, parameters: { ...p, required_status_checks: checks } };
      }
      if (rule.type === "code_scanning" && p) {
        const tools = [...p.code_scanning_tools].sort(byKey("tool"));
        return { ...rule, parameters: { ...p, code_scanning_tools: tools } };
      }
      return rule;
    })
    .sort(byKey("type"));
  return { ...r, rules };
}

const repoSection = {
  name: "repo",
  async read(gh, repo, want) {
    const data = ok(await gh("GET", `repos/${repo}`), "repo");
    return Object.fromEntries(Object.keys(want).map((k) => [k, data[k]]));
  },
  async write(gh, repo, want) {
    ok(await gh("PATCH", `repos/${repo}`, want), "repo");
  },
};

// Toggle endpoints: GET answers 204/200 {enabled} when on and 404 or {enabled:false} when off.
const TOGGLES = {
  vulnerability_alerts: "vulnerability-alerts",
  automated_security_fixes: "automated-security-fixes",
  private_vulnerability_reporting: "private-vulnerability-reporting",
};

const securitySection = {
  name: "security",
  async read(gh, repo) {
    const live = {};
    for (const [key, endpoint] of Object.entries(TOGGLES)) {
      const res = await gh("GET", `repos/${repo}/${endpoint}`);
      if (res.status === 404) live[key] = false;
      else live[key] = res.status === 204 ? true : ok(res, key).enabled;
    }
    const sa = ok(await gh("GET", `repos/${repo}`), "repo").security_and_analysis;
    if (!sa) throw new Unreadable("security_and_analysis: not returned (needs admin)");
    live.secret_scanning = sa.secret_scanning?.status;
    live.secret_scanning_push_protection = sa.secret_scanning_push_protection?.status;
    live.code_scanning_default_setup = ok(
      await gh("GET", `repos/${repo}/code-scanning/default-setup`),
      "code scanning default setup",
    ).state;
    return live;
  },
  async write(gh, repo, want, live) {
    // Only what drifts. Vulnerability alerts first: automated security fixes need them.
    for (const [key, endpoint] of Object.entries(TOGGLES)) {
      if (want[key] !== live[key]) {
        ok(await gh(want[key] ? "PUT" : "DELETE", `repos/${repo}/${endpoint}`), key);
      }
    }
    const scanning = ["secret_scanning", "secret_scanning_push_protection"];
    if (scanning.some((k) => want[k] !== live[k])) {
      const security_and_analysis = Object.fromEntries(
        scanning.map((k) => [k, { status: want[k] }]),
      );
      ok(await gh("PATCH", `repos/${repo}`, { security_and_analysis }), "security_and_analysis");
    }
    if (want.code_scanning_default_setup !== live.code_scanning_default_setup) {
      ok(
        await gh("PATCH", `repos/${repo}/code-scanning/default-setup`, {
          state: want.code_scanning_default_setup,
        }),
        "code scanning default setup",
      );
    }
  },
};

const actionsSection = {
  name: "actions",
  async read(gh, repo) {
    return {
      permissions: ok(await gh("GET", `repos/${repo}/actions/permissions`), "actions permissions"),
      workflow: ok(
        await gh("GET", `repos/${repo}/actions/permissions/workflow`),
        "workflow permissions",
      ),
    };
  },
  async write(gh, repo, want) {
    ok(
      await gh("PUT", `repos/${repo}/actions/permissions`, want.permissions),
      "actions permissions",
    );
    ok(
      await gh("PUT", `repos/${repo}/actions/permissions/workflow`, want.workflow),
      "workflow permissions",
    );
  },
};

const labelsSection = {
  name: "labels",
  async read(gh, repo, want) {
    const live = [];
    for (const label of want) {
      const res = await gh("GET", `repos/${repo}/labels/${encodeURIComponent(label.name)}`);
      if (res.status === 404) {
        live.push(null);
        continue;
      }
      const d = ok(res, `label ${label.name}`);
      live.push({ name: d.name, color: d.color.toUpperCase(), description: d.description ?? "" });
    }
    return live;
  },
  async write(gh, repo, want, live) {
    for (const [i, label] of want.entries()) {
      if (live[i] === null) {
        ok(await gh("POST", `repos/${repo}/labels`, label), `label ${label.name}`);
      } else if (diffValues(label, live[i]).length > 0) {
        const url = `repos/${repo}/labels/${encodeURIComponent(label.name)}`;
        ok(await gh("PATCH", url, label), `label ${label.name}`);
      }
    }
  },
};

async function findRuleset(gh, repo, name) {
  const list = ok(await gh("GET", `repos/${repo}/rulesets?includes_parents=false`), "rulesets");
  return list.find((r) => r.name === name) ?? null;
}

/** A ruleset section: matches the live ruleset by name, writes it whole. */
const rulesetSectionFor = (name) => ({
  name,
  async read(gh, repo, want) {
    const found = await findRuleset(gh, repo, want.name);
    if (!found) return null;
    return normalizeRuleset(ok(await gh("GET", `repos/${repo}/rulesets/${found.id}`), name));
  },
  async write(gh, repo, want) {
    const found = await findRuleset(gh, repo, want.name);
    if (found) ok(await gh("PUT", `repos/${repo}/rulesets/${found.id}`, want), name);
    else ok(await gh("POST", `repos/${repo}/rulesets`, want), name);
  },
});

/**
 * AI-694: drops the live `name` ruleset's required checks that `keep` doesn't list, and changes
 * nothing else (only `rules` is sent). A baseline update PR runs this when it opens: a check its
 * workflows no longer report would otherwise stay required and block the PR forever, since the
 * full settings apply only after it merges (AI-577). It never leaves the rule empty: when no
 * live check is kept, the rule requires `keep` instead, so `main` always has required checks
 * (security review: other PRs then wait on the update PR's merge). Otherwise it adds no check.
 * Returns the dropped names, [] when there were none or the repo has no such ruleset.
 */
export async function dropStaleChecks(gh, repo, name, keep) {
  const found = await findRuleset(gh, repo, name);
  if (!found) return [];
  const live = ok(await gh("GET", `repos/${repo}/rulesets/${found.id}`), name);
  const allowed = new Set(keep);
  const dropped = [];
  const rules = [];
  for (const rule of live.rules ?? []) {
    if (rule.type !== "required_status_checks") {
      rules.push(rule);
      continue;
    }
    const checks = rule.parameters?.required_status_checks ?? [];
    const kept = checks.filter((c) => allowed.has(c.context));
    dropped.push(...checks.filter((c) => !allowed.has(c.context)).map((c) => c.context));
    // Never empty: with none kept, the new baseline's checks, from the same app as the old ones.
    const app = checks.find((c) => c.integration_id !== undefined)?.integration_id;
    const next =
      kept.length > 0
        ? kept
        : keep.map((context) =>
            app === undefined ? { context } : { context, integration_id: app },
          );
    if (next.length > 0) {
      rules.push({ ...rule, parameters: { ...rule.parameters, required_status_checks: next } });
    }
  }
  if (dropped.length === 0) return [];
  ok(await gh("PUT", `repos/${repo}/rulesets/${found.id}`, { rules }), name);
  return dropped;
}

export const SECTIONS = [
  repoSection,
  securitySection,
  actionsSection,
  labelsSection,
  rulesetSectionFor("ruleset"),
  rulesetSectionFor("tags"),
  rulesetSectionFor("tag-create"),
];

/** Desired value for a section, from the parsed github/*.json files. */
export function desiredFor(name, config) {
  if (name === "ruleset") return normalizeRuleset(config.ruleset);
  if (name === "tags") return normalizeRuleset(config.tags);
  if (name === "tag-create") return normalizeRuleset(config.tagCreate);
  return config[name];
}

const RULESET_SECTIONS = new Set(["ruleset", "tags", "tag-create"]);

/**
 * The desired value for a section given what is live: a ruleset's kept-local rules
 * (`config.keepLiveRules`, AI-585) are the live ones, so they are never diffed or overwritten.
 */
export function wantFor(name, config, live) {
  const want = desiredFor(name, config);
  const keep = config.keepLiveRules ?? [];
  if (keep.length === 0 || !RULESET_SECTIONS.has(name)) return want;
  const kept = (r) => keep.includes(`${want.name}/${r.type}`);
  const liveRules = (live?.rules ?? []).filter(kept);
  return normalizeRuleset({
    ...want,
    rules: [...want.rules.filter((r) => !kept(r)), ...liveRules],
  });
}

/**
 * Diffs each named section. Returns [{ section, status: "ok" | "drift" | "unreadable", diffs, error }].
 */
export async function checkSections(gh, repo, config, names) {
  const results = [];
  for (const section of SECTIONS.filter((s) => names.includes(s.name))) {
    const want = desiredFor(section.name, config);
    try {
      const live = await section.read(gh, repo, want);
      const diffs =
        live === null
          ? [{ setting: "", want: "present", have: "missing" }]
          : diffValues(wantFor(section.name, config, live), live);
      const status = diffs.some((d) => d.have !== UNREADABLE)
        ? "drift"
        : diffs.length > 0
          ? "unreadable"
          : "ok";
      results.push({ section: section.name, status, diffs, live });
    } catch (e) {
      if (!(e instanceof Unreadable)) throw e;
      results.push({ section: section.name, status: "unreadable", diffs: [], error: e.message });
    }
  }
  return results;
}

/** Writes every drifting section, then re-checks. Returns the re-check results. */
export async function applySections(gh, repo, config, names) {
  const before = await checkSections(gh, repo, config, names);
  for (const r of before.filter((x) => x.status === "drift")) {
    const section = SECTIONS.find((s) => s.name === r.section);
    await section.write(gh, repo, wantFor(r.section, config, r.live), r.live);
  }
  return checkSections(gh, repo, config, names);
}

/** The github/*.json files as one config; `read(name)` returns a file's text. */
export function parseConfig(read) {
  const json = (f) => JSON.parse(read(f));
  return {
    repo: json("repo.json"),
    security: json("security.json"),
    actions: json("actions.json"),
    labels: json("labels.json"),
    ruleset: json("ruleset-main.json"),
    tags: json("ruleset-tags.json"),
    tagCreate: json("ruleset-tag-create.json"),
    sourceOnlyChecks: json("source-only.json").required_status_checks,
    managedOnlyChecks: json("source-only.json").managed_only_checks ?? [],
    releaseTagAppId: json("source-only.json").release_tag_app_id,
  };
}

/** The config files `parseConfig` reads, in `platform/baseline/github/`. */
export const CONFIG_FILES = [
  "repo.json",
  "security.json",
  "actions.json",
  "labels.json",
  "ruleset-main.json",
  "ruleset-tags.json",
  "ruleset-tag-create.json",
  "source-only.json",
];

/** The ruleset with the named required checks left out. */
function withoutChecks(ruleset, names) {
  const drop = new Set(names);
  const rules = ruleset.rules.map((rule) =>
    rule.type === "required_status_checks"
      ? {
          ...rule,
          parameters: {
            ...rule.parameters,
            required_status_checks: rule.parameters.required_status_checks.filter(
              (c) => !drop.has(c.context),
            ),
          },
        }
      : rule,
  );
  return { ...ruleset, rules };
}

/**
 * The config for one repo: repos other than the baseline source don't get source-only checks,
 * and the source doesn't get managed-only ones (`e2e`, AI-490). On the source, `tagAppId` (the
 * control plane App's numeric id) may create `v*` tags: the `create-release-tags` ruleset lets it
 * bypass `creation` only (ADR-0168, AI-416); moving and deleting stay admin-only in
 * `protect-release-tags`.
 */
export function configFor(config, repo, source, { tagAppId = null, project = null } = {}) {
  if (repo.toLowerCase() === source.toLowerCase()) {
    const own = {
      ...config,
      ruleset: withoutChecks(config.ruleset, config.managedOnlyChecks ?? []),
    };
    if (tagAppId === null) return own;
    if (!Number.isSafeInteger(tagAppId) || tagAppId <= 0) throw new Error("bad App id");
    const app = { actor_id: tagAppId, actor_type: "Integration", bypass_mode: "always" };
    const bypass = [...config.tagCreate.bypass_actors, app];
    return { ...own, tagCreate: { ...config.tagCreate, bypass_actors: bypass } };
  }
  const managed = { ...config, ruleset: withoutChecks(config.ruleset, config.sourceOnlyChecks) };
  return project ? withProjectBaseline(managed, project) : managed;
}

const RULESET_KEYS = ["ruleset", "tags", "tagCreate"];

/**
 * A managed repo's config under its project's baseline config (AI-585, ADR-0217), as
 * `resolveBaseline` resolved it: required checks of off workflows dropped, off rules
 * (`<ruleset name>/<rule type>`) left out, and kept-local rules marked so each check and apply
 * uses the repo's live rule of that type (or none). The security floor never reaches here.
 */
export function withProjectBaseline(
  config,
  { droppedChecks = [], rulesOff = [], rulesKeptLocal = [] },
) {
  const off = new Set(rulesOff);
  const out = { ...config, keepLiveRules: [...rulesKeptLocal] };
  for (const key of RULESET_KEYS) {
    const rs = key === "ruleset" ? withoutChecks(config[key], droppedChecks) : config[key];
    out[key] = { ...rs, rules: rs.rules.filter((r) => !off.has(`${rs.name}/${r.type}`)) };
  }
  return out;
}
