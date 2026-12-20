/**
 * Web Config Studio HTTP routes (ADR-0028).
 *
 * Exposes safe, path-confined read/list, offline schema + cross-document validation with line
 * diffs, live intake/webhook/router filter simulation (zero silent drops), draft rehearsal of a
 * sample work item through the real workflow simulator (config-rehearse.ts), and RBAC-gated saving
 * via atomic `.factory/` apply (`@agentrail/config`) or Git PR proposal (`mode: "pr"`).
 */
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { applyConfig } from "@agentrail/config";
import {
  API_ROUTES,
  type ConfigApplyRequest,
  type ConfigApplyResponse,
  type ConfigDiagnostic,
  type ConfigFileCategory,
  type ConfigFileResponse,
  type ConfigFilterMatch,
  type ConfigPlanChange,
  type ConfigRouterSimulation,
  type ConfigSaveMode,
  type ConfigTestFilterRequest,
  type ConfigTestFilterResponse,
  type ConfigTreeEntry,
  type ConfigValidateRequest,
  type ConfigValidateResponse,
  documentKind,
  type Factory,
  type ModelRouter,
  type ModelRouterSpec,
  type Principal,
  type Sha256,
  type TeamPolicyImpact,
  validate,
  type WorkItem,
} from "@agentrail/contracts";
import {
  checkRouterExpressions,
  resolveModelRouterSync,
  type TeamPolicyView,
  WORKTREE_CONFIG_FILE,
} from "@agentrail/workflow";
import type { Context, Hono } from "hono";
import { parse as parseYaml } from "yaml";
import type { error as errorFn, jsonBody as jsonBodyFn } from "./app.ts";
import {
  CONFIG_REHEARSE_ROUTE,
  type ConfigRehearseRequest,
  type ConfigTreeWithRevision,
  rehearseDraft,
  revisionStatus,
  snapshotOf,
} from "./config-rehearse.ts";
import { isRecord } from "./requests.ts";
import { denied, type ServerEnv } from "./team.ts";

export interface ProposeConfigPrInput {
  files: { path: string; content: string }[];
  changes: ConfigPlanChange[];
  branch: string;
  title: string;
  body: string;
  actor: Principal;
}

export interface ProposeConfigPrResult {
  branch: string;
  url?: string;
  number?: number;
  title: string;
  status: "opened" | "prepared";
}

export interface ConfigStudioOptions {
  /** Absolute path to the repository root (containing `.factory/`) or the `.factory/` dir itself. */
  factoryDir?: string;
  /** Whether saving is enabled. False on read-only replicas. Default: true. */
  writable?: boolean;
  /** Default save mode advertised to the UI. Default: "atomic". */
  defaultMode?: ConfigSaveMode;
  /** Optional forge PR proposal handler for Git-backed repos (`mode: "pr"`). */
  proposePr?: (
    input: ProposeConfigPrInput,
  ) => Promise<ProposeConfigPrResult> | ProposeConfigPrResult;
  /** Optional team policy reader for `checkTeamPolicy` dry-run checks. */
  teamPolicy?: () => Promise<TeamPolicyView | undefined> | TeamPolicyView | undefined;
}

const MAX_CONFIG_BODY = 512 * 1024;
const ALLOWED_EXT = /\.(ya?ml|md|json)$/i;
const SKIP_DIRS = new Set([".git", ".schemas", "resources", "skills", "rubrics"]);

function sha256(text: string): Sha256 {
  return `sha256:${createHash("sha256").update(text).digest("hex")}` as Sha256;
}

export function resolveFactoryRoot(dir: string): string {
  const abs = resolve(dir);
  if (abs.endsWith(`${sep}.factory`) || existsSync(join(abs, "factory.yaml"))) return abs;
  const child = join(abs, ".factory");
  return existsSync(child) ? child : abs;
}

function repoRootFor(factoryRoot: string): string {
  return factoryRoot.endsWith(`${sep}.factory`) ? dirname(factoryRoot) : factoryRoot;
}

function categoryFor(relPath: string): ConfigFileCategory {
  if (relPath === "factory.yaml" || relPath === "factory.yml") return "factory";
  const top = relPath.split("/")[0] ?? "";
  switch (top) {
    case "workflows":
    case "agents":
    case "routers":
    case "gates":
    case "approvals":
    case "runners":
    case "profiles":
    case "pools":
    case "benchmarks":
      return top;
    default:
      return "other";
  }
}

function formatFor(relPath: string): "yaml" | "markdown" | "json" {
  if (/\.md$/i.test(relPath)) return "markdown";
  if (/\.json$/i.test(relPath)) return "json";
  return "yaml";
}

/** Rejects traversal, absolute paths, hidden segments, and unsupported extensions. */
export function normalizeConfigRelPath(raw: string): string | null {
  const clean = raw.replaceAll("\\", "/").replace(/^\/+/, "").trim();
  if (!clean || clean.includes("\0") || clean.startsWith("..")) return null;
  const parts = clean.split("/");
  if (parts.some((p) => !p || p === "." || p === ".." || p.startsWith("."))) return null;
  if (!ALLOWED_EXT.test(clean)) return null;
  return clean;
}

export function confinedPath(factoryRoot: string, relPath: string): string | null {
  const norm = normalizeConfigRelPath(relPath);
  if (!norm) return null;
  const target = resolve(factoryRoot, norm);
  const rel = relative(factoryRoot, target);
  if (rel.startsWith("..") || rel.includes(`..${sep}`)) return null;
  if (existsSync(target)) {
    const stat = lstatSync(target);
    if (stat.isSymbolicLink()) return null;
    const realRoot = realpathSync(factoryRoot);
    const realTarget = realpathSync(target);
    if (relative(realRoot, realTarget).startsWith("..")) return null;
  }
  return target;
}

function parseAgentFrontmatter(
  content: string,
): { ok: true; meta: Record<string, unknown>; body: string } | { ok: false; error: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(content);
  if (!match)
    return {
      ok: false,
      error: "Agent Markdown must start with YAML front matter delimited by ---",
    };
  try {
    const meta = parseYaml(match[1] ?? "");
    if (!isRecord(meta)) return { ok: false, error: "Agent front matter must be a YAML mapping" };
    return { ok: true, meta, body: (match[2] ?? "").trim() };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export function listTree(factoryRoot: string): ConfigTreeEntry[] {
  if (!existsSync(factoryRoot)) return [];
  const entries: ConfigTreeEntry[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir).sort()) {
      const abs = join(dir, name);
      const st = lstatSync(abs);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        if (!SKIP_DIRS.has(name) && !name.startsWith(".")) walk(abs);
        continue;
      }
      if (!st.isFile() || !ALLOWED_EXT.test(name)) continue;
      const rel = relative(factoryRoot, abs).split(sep).join("/");
      const text = readFileSync(abs, "utf8");
      const format = formatFor(rel);
      let kind: string | undefined;
      let docName: string | undefined;
      if (format === "markdown" && rel.startsWith("agents/")) {
        kind = "Agent";
        const parsed = parseAgentFrontmatter(text);
        docName =
          parsed.ok && typeof parsed.meta.name === "string"
            ? parsed.meta.name
            : name.replace(/\.md$/i, "");
      } else if (format === "yaml" || format === "json") {
        try {
          const doc = format === "json" ? JSON.parse(text) : parseYaml(text);
          if (isRecord(doc)) {
            if (typeof doc.kind === "string") kind = doc.kind;
            if (isRecord(doc.metadata) && typeof doc.metadata.name === "string") {
              docName = doc.metadata.name;
            }
          }
        } catch {
          // Malformed files still appear in the tree so the editor can fix them.
        }
      }
      entries.push({
        path: rel,
        category: categoryFor(rel),
        ...(kind ? { kind } : {}),
        ...(docName ? { name: docName } : {}),
        format,
        digest: sha256(text),
        sizeBytes: Buffer.byteLength(text, "utf8"),
      });
    }
  };
  walk(factoryRoot);
  return entries.sort((a, b) => a.path.localeCompare(b.path));
}

function lineDiff(before: string | undefined, after: string): string {
  if (before === undefined) {
    return after
      .split(/\r?\n/)
      .map((l) => `+ ${l}`)
      .join("\n");
  }
  if (before === after) return "";
  const a = before.split(/\r?\n/);
  const b = after.split(/\r?\n/);
  const out: string[] = [];
  const max = Math.max(a.length, b.length);
  for (let i = 0; i < max; i++) {
    const left = a[i];
    const right = b[i];
    if (left === right) continue;
    if (left !== undefined) out.push(`- ${left}`);
    if (right !== undefined) out.push(`+ ${right}`);
  }
  return out.join("\n");
}

const SAMPLE_WORK: WorkItem = {
  id: "w_config_validate",
  title: "Config validation",
  source: { type: "web" },
  requester: { kind: "user", id: "studio" },
  domain: "software",
  riskTier: "low",
  labels: [],
  createdAt: "2026-12-06T00:00:00.000Z",
};

export function validateOverlay(
  factoryRoot: string | undefined,
  edits: readonly { path: string; content: string }[],
): {
  diagnostics: ConfigDiagnostic[];
  changes: ConfigPlanChange[];
  routers: Map<string, ModelRouterSpec>;
  factoryDoc?: Factory;
  workflowNames: Set<string>;
  /** Every `.factory/` file by relative path, with the edits applied. */
  merged: Map<string, string>;
} {
  const diagnostics: ConfigDiagnostic[] = [];
  const changes: ConfigPlanChange[] = [];
  const merged = new Map<string, string>();

  // Load existing files
  if (factoryRoot) {
    for (const entry of listTree(factoryRoot)) {
      const abs = confinedPath(factoryRoot, entry.path);
      if (abs && existsSync(abs)) merged.set(entry.path, readFileSync(abs, "utf8"));
    }
  }

  for (const edit of edits) {
    const norm = normalizeConfigRelPath(edit.path);
    if (!norm) {
      diagnostics.push({
        severity: "error",
        path: edit.path,
        pointer: "",
        code: "invalid-path",
        message: `Path ${JSON.stringify(edit.path)} is outside .factory/ or uses an unsupported extension.`,
      });
      continue;
    }
    const existing = merged.get(norm);
    const action: ConfigPlanChange["action"] =
      existing === undefined ? "create" : existing === edit.content ? "unchanged" : "update";
    changes.push({ path: norm, action, diff: lineDiff(existing, edit.content) });
    merged.set(norm, edit.content);
  }

  const routers = new Map<string, ModelRouterSpec>();
  const workflowNames = new Set<string>();
  let factoryDoc: Factory | undefined;

  for (const [rel, content] of [...merged.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const format = formatFor(rel);
    if (format === "markdown" && rel.startsWith("agents/")) {
      const parsed = parseAgentFrontmatter(content);
      if (!parsed.ok) {
        diagnostics.push({
          severity: "error",
          path: rel,
          pointer: "",
          code: "agent-frontmatter",
          message: parsed.error,
        });
        continue;
      }
      const checked = validate("Agent", parsed.meta);
      if (!checked.ok) {
        for (const issue of checked.errors) {
          diagnostics.push({
            severity: "error",
            path: rel,
            pointer: issue.pointer,
            code: issue.keyword,
            message: issue.message,
          });
        }
      }
      if (!parsed.body) {
        diagnostics.push({
          severity: "error",
          path: rel,
          pointer: "",
          code: "agent-body",
          message: "Agent instructions body must not be empty.",
        });
      }
      continue;
    }

    if (format !== "yaml" && format !== "json") continue;
    // The desktop daemon reads this file and checks it; it has no document kind. One in this save
    // is still checked, because `applyConfig` files a document by its kind, whatever its name.
    if (rel === WORKTREE_CONFIG_FILE && !changes.some((change) => change.path === rel)) continue;
    let parsed: unknown;
    try {
      parsed = format === "json" ? JSON.parse(content) : parseYaml(content);
    } catch (err) {
      diagnostics.push({
        severity: "error",
        path: rel,
        pointer: "",
        code: "parse-error",
        message: err instanceof Error ? err.message : String(err),
      });
      continue;
    }

    const kind = documentKind(parsed);
    if (!kind) {
      if (isRecord(parsed) && parsed.kind === "TeamPolicy") {
        const checked = validate("TeamPolicy", parsed);
        if (!checked.ok) {
          for (const issue of checked.errors) {
            diagnostics.push({
              severity: "error",
              path: rel,
              pointer: issue.pointer,
              code: issue.keyword,
              message: issue.message,
            });
          }
        }
        continue;
      }
      diagnostics.push({
        severity: "error",
        path: rel,
        pointer: "/kind",
        code: "unknown-kind",
        message: `Document does not declare a known factory/v1beta1 kind.`,
      });
      continue;
    }

    const checked = validate(kind, parsed);
    if (!checked.ok) {
      for (const issue of checked.errors) {
        diagnostics.push({
          severity: "error",
          path: rel,
          pointer: issue.pointer,
          code: issue.keyword,
          message: issue.message,
        });
      }
      continue;
    }

    if (kind === "Factory") factoryDoc = checked.value as Factory;
    if (kind === "WorkflowTemplate") {
      const name = (checked.value as { metadata: { name: string } }).metadata.name;
      workflowNames.add(name);
    }
    if (kind === "ModelRouter") {
      const router = checked.value as ModelRouter;
      routers.set(router.metadata.name, router.spec);
      for (const celErr of checkRouterExpressions(router.spec, SAMPLE_WORK)) {
        diagnostics.push({
          severity: "error",
          path: rel,
          pointer: `/${celErr.path.join("/")}`,
          code: "router-cel",
          message: celErr.message,
        });
      }
    }
  }

  // Cross-file check: verify any router references on agents/stages resolve.
  for (const [rel, content] of merged.entries()) {
    if (rel.startsWith("agents/") && rel.endsWith(".md")) {
      const parsed = parseAgentFrontmatter(content);
      if (parsed.ok && typeof parsed.meta.router === "string" && !routers.has(parsed.meta.router)) {
        diagnostics.push({
          severity: "error",
          path: rel,
          pointer: "/router",
          code: "unknown-router",
          message: `Unknown model router ${JSON.stringify(parsed.meta.router)}.`,
        });
      }
      if (parsed.ok && parsed.meta.model !== undefined && parsed.meta.router !== undefined) {
        diagnostics.push({
          severity: "error",
          path: rel,
          pointer: "/router",
          code: "model-and-router",
          message: "Agent cannot set both 'model' and 'router'.",
        });
      }
    }
  }

  return {
    diagnostics,
    changes,
    routers,
    ...(factoryDoc ? { factoryDoc } : {}),
    workflowNames,
    merged,
  };
}

function matchFilterObject(
  filter: Record<string, unknown> | undefined,
  payload: Record<string, unknown>,
): { matched: boolean; reasons: string[] } {
  if (!filter || Object.keys(filter).length === 0) {
    return {
      matched: true,
      reasons: ["No filter constraints; matches all events of this source type"],
    };
  }
  const reasons: string[] = [];
  let matched = true;
  for (const [key, expected] of Object.entries(filter)) {
    const actual = payload[key];
    if (Array.isArray(expected)) {
      const actualList = Array.isArray(actual) ? actual : actual === undefined ? [] : [actual];
      const hit = expected.some((v) => actualList.includes(v));
      if (hit) {
        reasons.push(`${key} matched (${JSON.stringify(actual)})`);
      } else {
        matched = false;
        reasons.push(
          `${key} did not match any of ${JSON.stringify(expected)} (got ${JSON.stringify(actual)})`,
        );
      }
    } else if (actual === expected || (Array.isArray(actual) && actual.includes(expected))) {
      reasons.push(`${key} == ${JSON.stringify(expected)}`);
    } else {
      matched = false;
      reasons.push(`${key} expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
    }
  }
  return { matched, reasons };
}

/**
 * Stages already-validated YAML/JSON documents and applies them atomically to `.factory/` with
 * `@agentrail/config`'s `applyConfig`, which keeps each document at the path it already has.
 */
export async function applyYamlEdits(
  factoryRoot: string,
  edits: readonly { path: string; content: string }[],
): Promise<{ ok: true } | { ok: false; status: 400 | 422; error: string }> {
  const stageDir = join(
    tmpdir(),
    `sf-config-studio-${Date.now()}-${Math.random().toString(16).slice(2)}`,
  );
  try {
    mkdirSync(stageDir, { recursive: true });
    for (const f of edits) {
      const norm = normalizeConfigRelPath(f.path);
      if (!norm) return { ok: false, status: 400, error: `invalid config path: ${f.path}` };
      const dst = join(stageDir, norm);
      mkdirSync(dirname(dst), { recursive: true });
      writeFileSync(dst, f.content, "utf8");
    }
    const applied = await applyConfig(
      repoRootFor(factoryRoot),
      stageDir,
      async () => {
        // The caller validated the merged tree (schemas + router CEL) with validateOverlay.
      },
      false,
    );
    return applied.ok ? { ok: true } : { ok: false, status: 422, error: applied.error };
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
  }
}

export function mayWriteConfig(c: Context<ServerEnv>, replica: boolean): Response | undefined {
  if (replica) return denied(c, "read_only_replica");
  const who = c.get("caller");
  if (!who) return undefined; // Solo local owner
  if (!who.view.can(who.actor, "team_policy.manage") && !who.view.can(who.actor, "nodes.manage")) {
    return denied(c, "role_required", "team_policy.manage");
  }
  return undefined;
}

export function configStudioRoutes(
  app: Hono<ServerEnv>,
  opts: ConfigStudioOptions | undefined,
  helpers: {
    error: typeof errorFn;
    jsonBody: typeof jsonBodyFn;
    replica: boolean;
    me: Principal;
  },
) {
  if (!opts) return;
  const { error, jsonBody, replica, me } = helpers;
  const factoryRoot = opts.factoryDir ? resolveFactoryRoot(opts.factoryDir) : undefined;
  const writable = Boolean(factoryRoot) && opts.writable !== false && !replica;
  const supportedModes: ConfigSaveMode[] = writable
    ? opts.proposePr
      ? ["atomic", "pr"]
      : ["atomic"]
    : [];
  const defaultMode: ConfigSaveMode = opts.defaultMode ?? "atomic";
  // The coordinator compiles `.factory/` once, at startup, which is when these routes are
  // mounted: this snapshot is the revision it runs. A save changes disk, not the running config.
  const running = factoryRoot ? snapshotOf(listTree(factoryRoot), sha256) : undefined;

  app.get(API_ROUTES.configTree, (c) => {
    const entries = factoryRoot ? listTree(factoryRoot) : [];
    const response: ConfigTreeWithRevision = {
      root: ".factory",
      writable,
      supportedModes,
      defaultMode,
      entries,
      ...(running ? { revision: revisionStatus(running, snapshotOf(entries, sha256)) } : {}),
    };
    return c.json(response);
  });

  app.get(API_ROUTES.configFile, (c) => {
    const rawPath = c.req.query("path") ?? "";
    const norm = normalizeConfigRelPath(rawPath);
    if (!norm) return error(c, 400, "invalid config path");
    const abs = factoryRoot ? confinedPath(factoryRoot, norm) : null;
    if (!abs || !existsSync(abs) || !statSync(abs).isFile()) {
      return error(c, 404, `config file not found: ${norm}`);
    }
    const content = readFileSync(abs, "utf8");
    const format = formatFor(norm);
    let kind: string | undefined;
    if (format === "markdown" && norm.startsWith("agents/")) kind = "Agent";
    else if (format === "yaml" || format === "json") {
      try {
        const parsed = format === "json" ? JSON.parse(content) : parseYaml(content);
        if (isRecord(parsed) && typeof parsed.kind === "string") kind = parsed.kind;
      } catch {
        // leave kind undefined
      }
    }
    const response: ConfigFileResponse = {
      path: norm,
      category: categoryFor(norm),
      ...(kind ? { kind } : {}),
      format,
      digest: sha256(content),
      content,
    };
    return c.json(response);
  });

  app.post(API_ROUTES.configValidate, async (c) => {
    const parsed = await jsonBody(c, MAX_CONFIG_BODY);
    if (!parsed.ok) return parsed.response;
    const body = parsed.value as Partial<ConfigValidateRequest>;
    if (!isRecord(body) || !Array.isArray(body.files)) {
      return error(c, 400, "files array is required");
    }
    const files = body.files.filter(
      (f): f is { path: string; content: string } =>
        isRecord(f) && typeof f.path === "string" && typeof f.content === "string",
    );
    const result = validateOverlay(factoryRoot, files);
    let policyImpacts: TeamPolicyImpact[] | undefined;
    if (body.checkTeamPolicy && opts.teamPolicy) {
      const policy = await opts.teamPolicy();
      const allow = policy?.policy?.spec.allow;
      if (allow) {
        policyImpacts = [];
        for (const [name, spec] of result.routers.entries()) {
          const checked = resolveModelRouterSync({
            name,
            spec,
            policyAllow: allow,
            context: { workItem: SAMPLE_WORK },
          });
          policyImpacts.push(
            checked.ok
              ? { repo: ".factory", workflow: `router:${name}`, status: "ok" }
              : {
                  repo: ".factory",
                  workflow: `router:${name}`,
                  status: "refused",
                  reasons: [checked.error],
                },
          );
        }
      }
    }
    const response: ConfigValidateResponse = {
      ok: !result.diagnostics.some((d) => d.severity === "error"),
      diagnostics: result.diagnostics,
      changes: result.changes,
      ...(policyImpacts ? { policyImpacts } : {}),
    };
    return c.json(response);
  });

  app.post(API_ROUTES.configTestFilter, async (c) => {
    const parsed = await jsonBody(c, MAX_CONFIG_BODY);
    if (!parsed.ok) return parsed.response;
    const body = parsed.value as Partial<ConfigTestFilterRequest>;
    if (!isRecord(body) || typeof body.source !== "string" || !isRecord(body.payload)) {
      return error(c, 400, "source and payload object are required");
    }
    const overrides = Array.isArray(body.overrides)
      ? body.overrides.filter(
          (f): f is { path: string; content: string } =>
            isRecord(f) && typeof f.path === "string" && typeof f.content === "string",
        )
      : [];
    const overlay = validateOverlay(factoryRoot, overrides);

    // Evaluate every intake source declared in factory.yaml with explicit reasons (zero silent drops).
    const matches: ConfigFilterMatch[] = [];
    const intakeSources = overlay.factoryDoc?.spec.intake?.sources ?? [];
    for (const [idx, src] of intakeSources.entries()) {
      const id = src.id ?? `intake_${idx}`;
      const workflow = src.workflow ?? "(unassigned)";
      const typeMatches =
        src.type === body.source ||
        (body.event ? src.type === `${body.source}.${body.event}` : false);
      if (!typeMatches) {
        matches.push({
          id,
          sourceType: src.type,
          workflow,
          matched: false,
          reasons: [`Source type ${src.type} does not match inbound source ${body.source}`],
        });
        continue;
      }
      const checked = matchFilterObject(
        isRecord(src.filter) ? src.filter : undefined,
        body.payload,
      );
      matches.push({
        id,
        sourceType: src.type,
        workflow,
        matched: checked.matched,
        reasons: checked.reasons,
      });
    }

    // Simulate all ModelRouters against the provided workItem/stage/diff context.
    const policy = opts.teamPolicy ? await opts.teamPolicy() : undefined;
    const simWork: WorkItem = {
      ...SAMPLE_WORK,
      title: body.workItem?.title ?? String(body.payload.title ?? "Simulated work item"),
      domain: body.workItem?.domain ?? "software",
      ...(body.workItem?.class ? { class: body.workItem.class } : {}),
      riskTier: body.workItem?.riskTier ?? "low",
      labels:
        body.workItem?.labels ??
        (Array.isArray(body.payload.labels)
          ? body.payload.labels.filter((x): x is string => typeof x === "string")
          : []),
    };
    const routers: ConfigRouterSimulation[] = [];
    for (const [name, spec] of [...overlay.routers.entries()].sort(([a], [b]) =>
      a.localeCompare(b),
    )) {
      const res = resolveModelRouterSync({
        name,
        spec,
        ...(policy?.policy?.spec.allow ? { policyAllow: policy.policy.spec.allow } : {}),
        context: {
          workItem: simWork,
          risk: simWork.riskTier ?? "low",
          change: {
            paths: body.diff?.paths ?? [],
            filesChanged: body.diff?.filesChanged ?? 0,
            linesChanged: body.diff?.linesChanged ?? 0,
          },
          stage: {
            id: body.stage?.id ?? "implement",
            attempt: body.stage?.attempt ?? 1,
            retryCount: body.stage?.retryCount ?? 0,
            priorGateFailures: body.stage?.priorGateFailures ?? 0,
          },
        },
      });
      routers.push(
        res.ok
          ? { router: name, ok: true, decision: res.value }
          : { router: name, ok: false, error: res.error },
      );
    }

    const response: ConfigTestFilterResponse = { matches, routers };
    return c.json(response);
  });

  app.post(CONFIG_REHEARSE_ROUTE, async (c) => {
    const parsed = await jsonBody(c, MAX_CONFIG_BODY);
    if (!parsed.ok) return parsed.response;
    const body = parsed.value as Partial<ConfigRehearseRequest>;
    if (!isRecord(body) || typeof body.title !== "string" || body.title.trim() === "") {
      return error(c, 400, "title is required");
    }
    if (body.files !== undefined && !Array.isArray(body.files)) {
      return error(c, 400, "files must be an array");
    }
    if (
      body.labels !== undefined &&
      (!Array.isArray(body.labels) || body.labels.some((l) => typeof l !== "string"))
    ) {
      return error(c, 400, "labels must be an array of strings");
    }
    for (const key of ["body", "repo", "workflow", "scenario"] as const) {
      if (body[key] !== undefined && typeof body[key] !== "string") {
        return error(c, 400, `${key} must be a string`);
      }
    }
    const files = (body.files ?? []).filter(
      (f): f is { path: string; content: string } =>
        isRecord(f) && typeof f.path === "string" && typeof f.content === "string",
    );
    const overlay = validateOverlay(factoryRoot, files);
    const response = await rehearseDraft({
      merged: overlay.merged,
      diagnostics: overlay.diagnostics,
      changes: overlay.changes,
      request: {
        title: body.title.trim(),
        ...(body.body === undefined ? {} : { body: body.body }),
        ...(body.labels === undefined
          ? {}
          : { labels: body.labels.map((l) => l.trim()).filter((l) => l !== "") }),
        ...(body.repo === undefined ? {} : { repo: body.repo }),
        ...(body.workflow === undefined ? {} : { workflow: body.workflow }),
        ...(body.scenario === undefined ? {} : { scenario: body.scenario }),
      },
    });
    return c.json(response);
  });

  app.post(API_ROUTES.configApply, async (c) => {
    const authErr = mayWriteConfig(c, replica);
    if (authErr) return authErr;
    if (!writable) return error(c, 403, "configuration studio is read-only");
    const parsed = await jsonBody(c, MAX_CONFIG_BODY);
    if (!parsed.ok) return parsed.response;
    const body = parsed.value as Partial<ConfigApplyRequest>;
    if (!isRecord(body) || !Array.isArray(body.files) || body.files.length === 0) {
      return error(c, 400, "non-empty files array is required");
    }
    const files = body.files.filter(
      (f): f is { path: string; content: string } =>
        isRecord(f) && typeof f.path === "string" && typeof f.content === "string",
    );
    const mode: ConfigSaveMode = body.mode === "pr" ? "pr" : "atomic";
    const validation = validateOverlay(factoryRoot, files);
    const errors = validation.diagnostics.filter((d) => d.severity === "error");
    if (errors.length > 0) {
      return c.json(
        {
          ok: false,
          error: `Validation failed with ${errors.length} error(s): ${errors[0]?.message ?? "invalid config"}`,
          diagnostics: validation.diagnostics,
        },
        422,
      );
    }

    const actor = c.get("caller")?.actor ?? me;
    const changed = validation.changes.some((ch) => ch.action !== "unchanged");

    if (mode === "pr") {
      const branch =
        (typeof body.branch === "string" && body.branch.trim()) ||
        `factory/config-studio-${Date.now().toString(36)}`;
      const title =
        (typeof body.prTitle === "string" && body.prTitle.trim()) ||
        "chore(factory): update configuration via Config Studio";
      const prBody =
        (typeof body.prBody === "string" && body.prBody.trim()) ||
        `Updated ${validation.changes
          .filter((ch) => ch.action !== "unchanged")
          .map((ch) => ch.path)
          .join(", ")}`;
      const pr: ProposeConfigPrResult = opts.proposePr
        ? await opts.proposePr({
            files,
            changes: validation.changes,
            branch,
            title,
            body: prBody,
            actor,
          })
        : { branch, title, status: "prepared" };
      const response: ConfigApplyResponse = {
        ok: true,
        mode: "pr",
        changed,
        changes: validation.changes,
        pr,
      };
      return c.json(response);
    }

    // Atomic apply: stage YAML documents via @agentrail/config `applyConfig` and write agent Markdown safely.
    if (!factoryRoot) return error(c, 403, "config studio is read-only on this server");
    const yamlEdits = files.filter((f) => /\.(ya?ml|json)$/i.test(f.path));
    const mdEdits = files.filter((f) => /\.md$/i.test(f.path));

    if (yamlEdits.length > 0) {
      const applied = await applyYamlEdits(factoryRoot, yamlEdits);
      if (!applied.ok) return error(c, applied.status, applied.error);
    }

    for (const f of mdEdits) {
      const norm = normalizeConfigRelPath(f.path);
      if (!norm) return error(c, 400, `invalid config path: ${f.path}`);
      const dst = confinedPath(factoryRoot, norm);
      if (!dst) return error(c, 400, `unsafe config path: ${norm}`);
      mkdirSync(dirname(dst), { recursive: true });
      writeFileSync(dst, f.content, "utf8");
    }

    const response: ConfigApplyResponse = {
      ok: true,
      mode: "atomic",
      changed,
      changes: validation.changes,
    };
    return c.json(response);
  });
}
