// AI-447, AI-1128: in the web app's screens and components a write starts only from ActionButton,
// which shows pending, done and the API's error where Andy clicked. These run eslint.config.js's
// own no-restricted-syntax blocks for apps/web/src on small snippets.
import { join } from "node:path";
import { Linter } from "eslint";
import { describe, expect, it } from "vitest";
import config from "../eslint.config.js";

const root = join(import.meta.dirname, "..");
const webBlocks = config.filter(
  (block) =>
    block.rules?.["no-restricted-syntax"] &&
    block.files?.some((glob) => glob.startsWith("apps/web/src/")),
);
const linter = new Linter({ cwd: root });
const base = {
  files: ["**/*.tsx"],
  languageOptions: { parserOptions: { ecmaFeatures: { jsx: true } } },
};

/** The no-restricted-syntax lines for `code` as if it lived at `path` under apps/web/src. */
function flagged(path, code) {
  return linter
    .verify(code, [base, ...webBlocks], join(root, "apps/web/src", path))
    .filter((m) => m.ruleId === "no-restricted-syntax")
    .map((m) => m.line);
}

const NAMED_HANDLER = [
  "export function Save({ save }) {",
  "  const run = () => save.mutate(1);",
  "  return <button onClick={run}>Save</button>;",
  "}",
].join("\n");
const FORM_SUBMIT = [
  "export function Ask({ ask }) {",
  "  return <form onSubmit={(e) => { e.preventDefault(); ask.mutateAsync('q'); }} />;",
  "}",
].join("\n");
const CALLBACK_PROP = [
  "export function List({ revert }) {",
  "  return <Row onRevert={() => revert.mutate(3)} />;",
  "}",
].join("\n");
const INLINE_CLICK = "export const B = ({ s }) => <button onClick={() => s.mutate()}>Go</button>;";
const SWITCH = "export const T = ({ u }) => <Switch onCheckedChange={(on) => u.mutate({ on })} />;";
const SAVE_BESIDE_SWITCH = [
  "export function S({ u }) {",
  "  const run = () => u.mutate(1);",
  "  return <><Switch onCheckedChange={(on) => u.mutate({ on })} /><button onClick={run}>Save</button></>;",
  "}",
].join("\n");
const ALIASES = [
  "export function A({ save }) {",
  "  const { mutate } = useSave();",
  "  const go = save.mutateAsync;",
  "  return <button onClick={save.mutate}>Save</button>;",
  "}",
].join("\n");

describe("ActionButton lint rule", () => {
  it("GivenAWriteThroughANamedHandlerAFormOrACallbackProp_WhenLinted_ThenItFails", () => {
    expect(flagged("components/Save.tsx", NAMED_HANDLER)).toEqual([2]);
    expect(flagged("pages/AskPage.tsx", FORM_SUBMIT)).toEqual([2]);
    expect(flagged("components/inbox/List.tsx", CALLBACK_PROP)).toEqual([2]);
  });

  it("GivenADisableCommentWithAReason_WhenLinted_ThenTheExceptionPasses", () => {
    const code = NAMED_HANDLER.replace(
      "  const run",
      "  // eslint-disable-next-line no-restricted-syntax -- runs two writes\n  const run",
    );
    expect(flagged("components/Save.tsx", code)).toEqual([]);
  });

  it("GivenADestructuredAliasedOrUncalledWrite_WhenLinted_ThenItFails", () => {
    expect(flagged("components/Alias.tsx", ALIASES)).toEqual([2, 3, 4]);
  });

  it("GivenAControlThatSavesOnChange_WhenLinted_ThenOnlyItsChangeHandlerPasses", () => {
    expect(flagged("pages/ProjectSettingsPage.tsx", SWITCH)).toEqual([]);
    expect(flagged("pages/ProjectSettingsPage.tsx", INLINE_CLICK)).toEqual([1]);
    expect(flagged("pages/ProjectSettingsPage.tsx", SAVE_BESIDE_SWITCH)).toEqual([2]);
  });

  it("GivenActionButtonItselfOrATest_WhenLinted_ThenItsOwnWriteIsAllowed", () => {
    expect(flagged("components/ui/action-button.tsx", NAMED_HANDLER)).toEqual([]);
    expect(flagged("components/Save.test.tsx", NAMED_HANDLER)).toEqual([]);
  });
});
