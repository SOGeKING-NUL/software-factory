/**
 * `factory validate`'s workspace leaves the resource catalog (`.factory/resources/`, P2-36) out:
 * its bundle manifests aren't configuration, so they get no "unrecognized file" warning. Nor does
 * `.factory/worktree.yaml`, the desktop daemon's worktree hooks.
 */
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadWorkspace } from "../src/workspace.ts";
import { type TempRepo, tempRepo } from "./repos.ts";

const repos: TempRepo[] = [];
afterEach(() => {
  for (const repo of repos.splice(0)) repo.dispose();
});

describe("the workspace and the resource catalog", () => {
  it("skips .factory/resources/, and still warns about a stray YAML file elsewhere", () => {
    const repo = tempRepo({
      ".factory/resources/bundles/review/bundle.yaml": "skills: [review]\n",
      ".factory/stray/notes.yaml": "hello: world\n",
      ".factory/worktree.yaml": "postCreate: [bun install]\n",
    });
    repos.push(repo);
    const ws = loadWorkspace(join(repo.dir, ".factory"));
    const files = ws.problems.map((p) => p.file);
    expect(files.some((f) => f?.includes("resources/"))).toBe(false);
    expect(files.some((f) => f?.endsWith("worktree.yaml"))).toBe(false);
    expect(files.some((f) => f?.includes("stray/notes.yaml"))).toBe(true);
    expect([...ws.otherFiles].some((f) => f.startsWith("resources/"))).toBe(false);
  });
});
