/** `readFactoryDir` reads configuration, and leaves the resource catalog (`.factory/resources/`) out. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readFactoryDir } from "../src/index.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function factoryDir(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "sf-factory-dir-"));
  dirs.push(root);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

describe("readFactoryDir", () => {
  it("leaves out the resource catalog at the top, and nothing else", () => {
    const root = factoryDir({
      "factory.yaml": "kind: Factory\n",
      "gates/tests.yaml": "kind: Gate\n",
      // A bundle manifest in the catalog is no document kind, and is not configuration.
      "resources/bundles/review/bundle.yaml": "skills: [review]\n",
      // A directory named `resources` deeper down is still read.
      "workflows/resources/fetch.yaml": "kind: WorkflowTemplate\n",
    });
    const read = readFactoryDir(root);
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.value.map((d) => d.file)).toEqual([
      ".factory/factory.yaml",
      ".factory/gates/tests.yaml",
      ".factory/workflows/resources/fetch.yaml",
    ]);
  });

  it("leaves out the worktree hooks at the top, and nothing else by that name", () => {
    const root = factoryDir({
      "factory.yaml": "kind: Factory\n",
      "worktree.yaml": "postCreate:\n  - bun install\n",
      "gates/worktree.yaml": "kind: Gate\n",
    });
    const read = readFactoryDir(root);
    expect(read.ok && read.value.map((d) => d.file)).toEqual([
      ".factory/factory.yaml",
      ".factory/gates/worktree.yaml",
    ]);
  });

  it("doesn't fail on a catalog file that isn't valid YAML", () => {
    const root = factoryDir({
      "factory.yaml": "kind: Factory\n",
      "resources/bundles/broken/bundle.yaml": "skills: [\n",
    });
    expect(readFactoryDir(root).ok).toBe(true);
  });
});
