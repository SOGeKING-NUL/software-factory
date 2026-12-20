/**
 * Reads a `.factory/` directory's YAML documents for `compileFactory`. Agents (`agents/*.md`) are
 * not read here: they come through the `loadAgent` dependency (P1-19 writes the loader).
 * `.factory/resources/` isn't configuration either: it is the default home of the git catalog of
 * task profiles' resources (P2-36, `RESOURCE_CATALOG_DIR`), whose bundle manifests are YAML no
 * document kind describes, read by the resource resolver. Pack skills may also include their own YAML assets.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import type { FactoryDocument } from "./compile.ts";
import type { Result } from "./contract.ts";
import { parseTypedYaml } from "./typed-yaml.ts";

/** The catalog's default directory under `.factory/` (P2-36's `createGitCatalog` `root`). */
export const RESOURCE_CATALOG_DIR = "resources";

/** The desktop daemon's worktree hooks (`WORKTREE_CONFIG_PATH`): no document kind describes it. */
export const WORKTREE_CONFIG_FILE = "worktree.yaml";

export function readFactoryDir(
  root: string,
): Result<FactoryDocument[], { file: string; message: string }[]> {
  const docs: FactoryDocument[] = [];
  const errors: { file: string; message: string }[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir).sort()) {
      const abs = join(dir, name);
      if (statSync(abs).isDirectory()) {
        const topLevel = dir === root;
        if (
          name !== "agents" &&
          name !== "rubrics" &&
          !(topLevel && (name === RESOURCE_CATALOG_DIR || name === "skills"))
        )
          walk(abs);
        continue;
      }
      if (!/\.ya?ml$/i.test(name) || (dir === root && name === WORKTREE_CONFIG_FILE)) continue;
      const file = `.factory/${relative(root, abs).split(sep).join("/")}`;
      try {
        docs.push({ file, ...parseTypedYaml(readFileSync(abs, "utf8")) });
      } catch (error) {
        errors.push({ file, message: error instanceof Error ? error.message : String(error) });
      }
    }
  };
  walk(root);
  return errors.length > 0 ? { ok: false, error: errors } : { ok: true, value: docs };
}
