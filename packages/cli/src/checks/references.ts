import { existsSync } from "node:fs";
import { join } from "node:path";
import { nameHint } from "../hints.ts";
import type { Reporter } from "../report.ts";
import type { Kind } from "../seams.ts";
import { hasTemplate, isRec, matchPath, suggest, walkStrings } from "../util.ts";
import { type DocEntry, entriesOf, type Workspace } from "../workspace.ts";
import { builtinEntries, type Effective, versionOf } from "./extends.ts";

type Target =
  | "gate"
  | "approval"
  | "profile"
  | "runner"
  | "router"
  | "stage"
  | "artifact"
  | "workflow"
  | "rubric"
  | "pool";

interface Site {
  kind: Kind;
  pattern: string[];
  target: Target;
  /** Defaults to "error". */
  severity?: "error" | "warning";
}

const p = (s: string) => s.split(".");

/**
 * Every place a name refers to something else. One table, so adding a reference is one line.
 * Values that contain a `{{ template }}` are skipped: they can only be resolved at run time.
 */
const SITES: Site[] = [
  { kind: "WorkflowTemplate", pattern: p("spec.stages.*.gates.*"), target: "gate" },
  { kind: "WorkflowTemplate", pattern: p("spec.stages.*.gates.add.*"), target: "gate" },
  { kind: "WorkflowTemplate", pattern: p("spec.stages.*.approval"), target: "approval" },
  { kind: "WorkflowTemplate", pattern: p("spec.stages.*.policy"), target: "approval" },
  { kind: "WorkflowTemplate", pattern: p("spec.stages.*.profile"), target: "profile" },
  { kind: "WorkflowTemplate", pattern: p("spec.stages.*.runner"), target: "runner" },
  { kind: "WorkflowTemplate", pattern: p("spec.stages.*.router"), target: "router" },
  { kind: "WorkflowTemplate", pattern: p("spec.stages.*.stage.router"), target: "router" },
  { kind: "WorkflowTemplate", pattern: p("spec.defaults.profile"), target: "profile" },
  { kind: "WorkflowTemplate", pattern: p("spec.defaults.runner"), target: "runner" },
  { kind: "WorkflowTemplate", pattern: p("spec.defaults.router"), target: "router" },
  { kind: "BenchmarkSuite", pattern: p("spec.workflow"), target: "workflow" },
  { kind: "BenchmarkSuite", pattern: p("spec.variants.*.router"), target: "router" },
  { kind: "BenchmarkSuite", pattern: p("spec.variants.*.profile"), target: "profile" },
  { kind: "BenchmarkSuite", pattern: p("spec.variants.*.runner"), target: "runner" },
  {
    kind: "WorkflowTemplate",
    pattern: p("spec.stages.*.on_gate_fail.feedback_to"),
    target: "stage",
  },
  // Outputs in the plan's own sketch aren't all declared under `artifacts`, so this only warns.
  {
    kind: "WorkflowTemplate",
    pattern: p("spec.approvals.*.binds_to"),
    target: "artifact",
    severity: "warning",
  },
  { kind: "WorkflowTemplate", pattern: p("spec.gates.*.rubric"), target: "rubric" },
  { kind: "Gate", pattern: p("spec.rubric"), target: "rubric" },
  { kind: "Runner", pattern: p("spec.pool"), target: "pool" },
  { kind: "Factory", pattern: p("spec.routing.*.pool"), target: "pool" },
  { kind: "Factory", pattern: p("spec.routing.*.default"), target: "pool" },
  { kind: "Factory", pattern: p("**.workflow"), target: "workflow" },
  { kind: "Factory", pattern: p("**.profile"), target: "profile" },
  { kind: "Factory", pattern: p("**.runner"), target: "runner" },
  { kind: "Factory", pattern: p("**.router"), target: "router" },
];

/** True when the value at `path` names another object (a gate, a profile, a runner and so on). */
export function isReferenceSite(kind: Kind, path: ReadonlyArray<string | number>): boolean {
  return SITES.some((site) => site.kind === kind && matchPath(site.pattern, path));
}

/**
 * Targets that can live in other files. A single file given on its own can't resolve them: a gate
 * or an approval policy a workflow doesn't define inline may be in .factory/gates/ or
 * .factory/approvals/, as `factory init` writes its gates.
 */
const CROSS_FILE: ReadonlySet<Target> = new Set([
  "gate",
  "approval",
  "profile",
  "runner",
  "router",
  "workflow",
  "rubric",
  "pool",
]);

export function checkReferences(
  ws: Workspace,
  entry: DocEntry,
  kind: Kind,
  effective: Effective | undefined,
  r: Reporter,
): void {
  const names = new Map<Target, Set<string>>();
  const repoNames = (k: Kind) => new Set(entriesOf(ws, k).flatMap((e) => (e.name ? [e.name] : [])));
  names.set("profile", repoNames("TaskProfile"));
  names.set("runner", repoNames("Runner"));
  names.set("router", repoNames("ModelRouter"));
  const workflows = [...entriesOf(ws, "WorkflowTemplate"), ...builtinEntries()];
  names.set("workflow", new Set(workflows.flatMap((e) => e.name ?? [])));
  const factory = entriesOf(ws, "Factory")[0]?.data;
  const inlinePools =
    isRec(factory) && isRec(factory.spec) && isRec(factory.spec.pools)
      ? Object.keys(factory.spec.pools)
      : [];
  names.set("pool", new Set([...repoNames("Pool"), ...inlinePools]));
  // Names that can come from a base template are only known when the whole chain resolved.
  const known = effective?.complete ?? true;
  if (kind === "WorkflowTemplate") {
    const spec = effective?.spec ?? {};
    const keys = (v: unknown) => (isRec(v) ? Object.keys(v) : []);
    names.set("gate", new Set([...repoNames("Gate"), ...keys(spec.gates)]));
    names.set("approval", new Set([...repoNames("ApprovalPolicy"), ...keys(spec.approvals)]));
    names.set("artifact", new Set(keys(spec.artifacts)));
    names.set(
      "stage",
      new Set(
        Array.isArray(spec.stages)
          ? spec.stages.flatMap((s) => (isRec(s) && typeof s.id === "string" ? [s.id] : []))
          : [],
      ),
    );
  }
  const needsBase: Target[] = ["gate", "approval", "artifact", "stage"];

  walkStrings(entry.data, (path, value) => {
    for (const site of SITES) {
      if (site.kind !== kind || !matchPath(site.pattern, path)) continue;
      if (hasTemplate(value)) return;
      if (!known && needsBase.includes(site.target)) return;
      if (ws.single && CROSS_FILE.has(site.target)) return;
      const severity = site.severity ?? "error";
      if (site.target === "rubric") {
        if (!existsSync(join(ws.root, value))) {
          r.add(
            entry,
            severity,
            "missing-rubric",
            `rubric file ${value} not found under ${ws.rootDisplay}/`,
            path,
          );
        }
        return;
      }
      const existing = names.get(site.target) ?? new Set<string>();
      if (site.target === "workflow") {
        const [bare, version] = value.split("@") as [string, string | undefined];
        if (!existing.has(bare)) {
          r.add(
            entry,
            severity,
            "unknown-workflow",
            `no workflow named ${JSON.stringify(value)} in .factory/workflows or the built-in templates`,
            path,
            "value",
            { hint: referenceHint("workflow", bare, existing) },
          );
        } else if (version !== undefined) {
          const versions = workflows
            .filter((e) => e.name === bare)
            .flatMap((e) => versionOf(e) ?? []);
          if (!versions.includes(version))
            r.add(
              entry,
              severity,
              "unknown-workflow",
              `no version ${version} of workflow ${JSON.stringify(bare)} in .factory/workflows or the built-in templates`,
              path,
              "value",
              { hint: `Versions that exist: ${[...new Set(versions)].sort().join(", ")}.` },
            );
        }
        return;
      }
      if (!existing.has(value)) {
        r.add(
          entry,
          severity,
          `unknown-${site.target}`,
          unknownMessage(site.target, value),
          path,
          "value",
          { hint: referenceHint(site.target, value, existing) },
        );
      }
      return;
    }
  });
}

const TARGET_WORDS: Record<Target, string> = {
  gate: "gate",
  approval: "approval policy",
  profile: "task profile",
  runner: "runner",
  router: "model router",
  stage: "stage",
  artifact: "artifact",
  workflow: "workflow",
  rubric: "rubric",
  pool: "pool",
};

/** What to change: the name that was probably meant, or the names that exist. */
function referenceHint(target: Target, value: string, known: ReadonlySet<string>): string {
  const close = suggest(value, [...known], value.length < 6 ? 1 : 2);
  if (close !== undefined)
    return `Change it to ${JSON.stringify(close)}, the closest name that exists.`;
  return nameHint(TARGET_WORDS[target], value, known);
}

function unknownMessage(target: Target, value: string): string {
  const q = JSON.stringify(value);
  switch (target) {
    case "gate":
      return `unknown gate ${q}: not defined in this workflow's \`gates\` or in .factory/gates/`;
    case "approval":
      return `unknown approval policy ${q}: not defined in this workflow's \`approvals\` or in .factory/approvals/`;
    case "profile":
      return `unknown task profile ${q}: no file in .factory/profiles/ has that metadata.name`;
    case "runner":
      return `unknown runner ${q}: no file in .factory/runners/ has that metadata.name`;
    case "router":
      return `unknown model router ${q}: no file in .factory/routers/ has that metadata.name`;
    case "pool":
      return `unknown pool ${q}: not in factory.yaml's \`pools\` or in .factory/pools/`;
    case "stage":
      return `unknown stage ${q}: no stage in this workflow has that id`;
    case "artifact":
      return `${q} isn't declared under \`spec.artifacts\``;
    default:
      return `unknown ${target} ${q}`;
  }
}
