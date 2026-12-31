import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_PROFILE } from "./executor-profile.mjs";

/**
 * AI-1452: a copy of the executor profile without its own `infra/` rule, so a test shows that the
 * build-only guard (BUILD_ONLY_GLOBS) refuses `infra/` on its own.
 */
export const OPEN_INFRA_PROFILE = join(
  mkdtempSync(join(tmpdir(), "open-infra-profile-")),
  "profile.json",
);
const profile = JSON.parse(readFileSync(DEFAULT_PROFILE, "utf8"));
const { permissions } = profile.settings;
permissions.deny = permissions.deny.filter((rule) => rule !== "Edit(//**/infra/**)");
writeFileSync(OPEN_INFRA_PROFILE, JSON.stringify(profile));
