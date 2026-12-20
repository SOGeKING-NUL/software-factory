import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { run } from "../src/main.ts";

/**
 * Golden tests: every directory under test/fixtures is a project; `expected.txt` and
 * `expected.json` next to its `.factory/` are the exact output of `factory validate` (human
 * and `--json`). Regenerate with `UPDATE_GOLDEN=1 bun run test`, then read the diff.
 */
const fixtures = join(import.meta.dirname, "fixtures");
const cases = readdirSync(fixtures, { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .map((d) => d.name)
  .sort();

const update = process.env.UPDATE_GOLDEN === "1";

function check(file: string, actual: string) {
  if (update) {
    writeFileSync(file, actual);
    return;
  }
  expect(existsSync(file), `missing golden file ${file}; run with UPDATE_GOLDEN=1`).toBe(true);
  expect(actual).toBe(readFileSync(file, "utf8"));
}

// Fixtures that must exit 0 (warnings allowed). Every other fixture must exit 1.
const clean = new Set([
  "valid-minimal",
  "valid-extends",
  "valid-warnings",
  "valid-builtin-workflow",
]);

describe("factory validate golden output", () => {
  for (const name of cases) {
    it(name, () => {
      const dir = join(fixtures, name);
      const human = run(["validate", name], { cwd: fixtures });
      const json = run(["validate", name, "--json"], { cwd: fixtures });
      expect(human.stderr).toBe("");
      expect(json.stderr).toBe("");
      expect(human.code).toBe(clean.has(name) ? 0 : 1);
      expect(json.code).toBe(human.code);
      check(join(dir, "expected.txt"), human.stdout);
      check(join(dir, "expected.json"), json.stdout);
    });
  }

  it("has a fixture for each case it expects to be clean", () => {
    for (const name of clean) expect(cases).toContain(name);
  });
});
