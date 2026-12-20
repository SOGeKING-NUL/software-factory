/**
 * Config Studio draft rehearsal: compile `.factory/` with the editor's unsaved files laid over it,
 * in memory, and walk a sample work item through the selected workflow with the engine's
 * `simulate` (@agentrail/workflow), the same simulator `factory simulate` runs. The approval and
 * budget policies are the real ones the live engine enforces. Nothing is written and nothing runs.
 *
 * Also: the revision status Config Studio shows beside the tree, the digest of `.factory/` as the
 * coordinator loaded it at startup against the digest of what is saved on disk now. The
 * coordinator compiles `.factory/` once at startup and does not reload it, so a save only takes
 * effect after a restart.
 */
import { DEFAULT_AGENT_FILES, DEFAULT_AGENTS, parseAgent } from "@agentrail/agent-stage";
import { approvalPolicies } from "@agentrail/approvals";
import { budgetPolicy } from "@agentrail/budgets";
import {
  API_PREFIX,
  type ApprovalPolicySpec,
  type ConfigDiagnostic,
  type ConfigPlanChange,
  type ConfigTreeEntry,
  type ConfigTreeResponse,
  type FactoryEvent,
  type Principal,
  type RiskTier,
  type RunStatus,
  type Sha256,
  type WorkItem,
} from "@agentrail/contracts";
import {
  builtinTemplates,
  type CompiledWorkflow,
  compileFactory,
  defaultSimulationRepo,
  defaultSimulationWorkflow,
  type FactoryDocument,
  isTemplate,
  type LoadAgent,
  parseScenario,
  parseTypedYaml,
  renderTemplate,
  type Scenario,
  scopeOf,
  simulate,
  WORKTREE_CONFIG_FILE,
} from "@agentrail/workflow";
import { isRecord } from "./requests.ts";

// ---------------------------------------------------------------------------------------------
// Wire types. Config Studio's other routes live in @agentrail/contracts' API_ROUTES; this one is
// declared here, next to its handler, and the web client mirrors it.

/** `POST` — rehearse a sample work item against the unsaved draft. */
export const CONFIG_REHEARSE_ROUTE = `${API_PREFIX}/config/rehearse`;

export interface ConfigRehearseRequest {
  /** Unsaved draft files, laid over `.factory/` in memory. Omitted: rehearse what is on disk. */
  files?: { path: string; content: string }[];
  /** The sample work item's title. */
  title: string;
  body?: string;
  labels?: string[];
  /** "owner/name". Default: the issue intake source's first repository, else `acme/app`. */
  repo?: string;
  /** `name` or `name@version`. Default: the workflow the issue intake source starts. */
  workflow?: string;
  /** A scenario in `factory simulate --scenario` YAML (triage, gates, approvals, agents, ...). */
  scenario?: string;
}

/** One stage in the order the run started or skipped it. */
export interface ConfigRehearsalStage {
  stage: string;
  attempt: number;
  kind: string | null;
  entered: boolean;
  /** Why the stage did not run (`when_false`, ...), or null when it ran. */
  skippedReason: string | null;
}

/** A stop where the run waited for people, and who the policy lets decide. */
export interface ConfigRehearsalApproval {
  stage: string;
  attempt: number;
  policy: string;
  /** Per quorum group: how many approvals it needs and who the engine found eligible. */
  required: { group: string; count: number; eligible: string[] }[];
  /** Who the policy names as approvers, in plain words (`resolver codeowners`, `user:alice`). */
  approvers: string[];
  /** Separation-of-duties rules the policy applies (`requester`, `agent`, ...). */
  excludes: string[];
  /** People the engine excluded for this run under those rules. */
  excluded: string[];
  /** What the scenario's reviewer decided, or null when the run stopped before a decision. */
  decision: string | null;
  decidedBy: string | null;
  /**
   * Why the engine refused to open this approval (too few independent reviewers, a policy that
   * didn't resolve, ...), or null when it opened. A refused approval blocks the run.
   */
  blocked: string | null;
}

export interface ConfigRehearsalGatePass {
  stage: string;
  attempt: number;
  outcome: string;
  /** The first mandatory gate that did not pass. */
  stoppedAt: string | null;
  results: { gate: string; result: string }[];
}

export interface ConfigRehearsalRetry {
  stage: string;
  /** The attempt the retry starts. */
  attempt: number;
  cause: string;
  gate: string | null;
}

export interface ConfigRehearsal {
  workflow: { name: string; version: number; file: string; configDigest: string };
  workItem: { title: string; labels: string[]; repo: string };
  /** Every risk classification, in order; the last one is the run's tier. */
  risk: { tier: RiskTier; previousTier: RiskTier | null; setBy: string }[];
  status: RunStatus;
  reason: string | null;
  /** Where and why the run is blocked when it ends blocked, in the engine's words. */
  blocked: { stage: string | null; attempt: number | null; reason: string; detail: string } | null;
  stages: ConfigRehearsalStage[];
  approvals: ConfigRehearsalApproval[];
  gatePasses: ConfigRehearsalGatePass[];
  retries: ConfigRehearsalRetry[];
  /** What each scripted person did. */
  people: { kind: string; stage?: string; detail?: string }[];
  eventCount: number;
  /** Whether folding the event log again gives the same run (false is an engine bug). */
  replayMatches: boolean;
}

export interface ConfigRehearseResponse {
  /** True when the draft compiled and the rehearsal ran. */
  ok: boolean;
  /** Schema, compile and scenario problems. Any error means no rehearsal. */
  diagnostics: ConfigDiagnostic[];
  /** The draft against what is on disk. */
  changes: ConfigPlanChange[];
  /** Whether any draft file differs from what is saved on disk. */
  draft: boolean;
  rehearsal?: ConfigRehearsal;
}

/**
 * `.factory/` as the running coordinator loaded it against what is saved on disk now. Sent as an
 * optional `revision` field on the Config Studio tree response.
 */
export interface ConfigRevisionStatus {
  /** Digest of `.factory/` when the coordinator started. */
  running: Sha256;
  /** Digest of `.factory/` saved on disk now. */
  saved: Sha256;
  inSync: boolean;
  /** Files added, changed or removed on disk since the coordinator started. */
  changedPaths: string[];
  /** When the running digest was taken (the coordinator's start). */
  loadedAt: string;
}

export type ConfigTreeWithRevision = ConfigTreeResponse & { revision?: ConfigRevisionStatus };

// ---------------------------------------------------------------------------------------------
// Revision status

export interface ConfigSnapshot {
  digest: Sha256;
  files: Map<string, Sha256>;
  takenAt: string;
}

/**
 * A digest of the tree: each file's path and content digest, one per line, sorted by path. Any
 * added, removed or edited file changes it.
 */
export function snapshotOf(
  entries: readonly ConfigTreeEntry[],
  sha256: (text: string) => Sha256,
  now: () => Date = () => new Date(),
): ConfigSnapshot {
  const files = new Map(entries.map((e) => [e.path, e.digest] as const));
  const lines = [...files.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([path, digest]) => `${path} ${digest}\n`)
    .join("");
  return { digest: sha256(lines), files, takenAt: now().toISOString() };
}

export function revisionStatus(
  running: ConfigSnapshot,
  saved: ConfigSnapshot,
): ConfigRevisionStatus {
  const changed = new Set<string>();
  for (const [path, digest] of saved.files)
    if (running.files.get(path) !== digest) changed.add(path);
  for (const path of running.files.keys()) if (!saved.files.has(path)) changed.add(path);
  return {
    running: running.digest,
    saved: saved.digest,
    inSync: running.digest === saved.digest,
    changedPaths: [...changed].sort(),
    loadedAt: running.takenAt,
  };
}

// ---------------------------------------------------------------------------------------------
// Rehearsal

/** Directories under `.factory/` that hold no workflow configuration (as `readFactoryDir`). */
const NOT_CONFIG = new Set(["agents", "rubrics", "resources", "skills"]);
const encoder = new TextEncoder();

/** The documents `compileFactory` reads, named `.factory/<path>` as `readFactoryDir` names them. */
function factoryDocuments(merged: ReadonlyMap<string, string>): FactoryDocument[] {
  const docs: FactoryDocument[] = [];
  for (const [rel, content] of [...merged.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (!/\.ya?ml$/i.test(rel) || NOT_CONFIG.has(rel.split("/")[0] ?? "")) continue;
    if (rel === WORKTREE_CONFIG_FILE) continue;
    let parsed: { data: unknown; typed: unknown };
    try {
      parsed = parseTypedYaml(content);
    } catch {
      continue; // Reported by validation already.
    }
    // A team policy is the coordinator's, not a workflow document; validation checks it.
    if (isRecord(parsed.data) && parsed.data.kind === "TeamPolicy") continue;
    docs.push({ file: `.factory/${rel}`, ...parsed });
  }
  return docs;
}

/**
 * Agents as the CLI's loader finds them (`factory up`, `validate`, `simulate`), but from the
 * draft: `agents/<name>.md` in the merged tree, else the default agents built into the factory.
 */
function draftAgentLoader(merged: ReadonlyMap<string, string>): LoadAgent {
  return (name) => {
    const own = merged.get(`agents/${name}.md`);
    const parsed =
      own !== undefined
        ? parseAgent(encoder.encode(own), { file: `.factory/agents/${name}.md`, name })
        : (DEFAULT_AGENTS as readonly string[]).includes(name)
          ? parseAgent(
              encoder.encode(DEFAULT_AGENT_FILES[name as keyof typeof DEFAULT_AGENT_FILES]),
              {
                file: `builtin:agents/${name}.md`,
                name,
              },
            )
          : undefined;
    if (parsed === undefined)
      return { ok: false, error: { code: "agent_not_found", message: `no agent named ${name}` } };
    if (parsed.ok) return parsed;
    return {
      ok: false,
      error: {
        code: parsed.error.code,
        message: parsed.error.problems.map((p) => p.message).join("; ") || parsed.error.code,
      },
    };
  };
}

const workflowName = (ref: string) => ref.split("@")[0] ?? ref;

/**
 * Whether compiling needs the built-in templates, as the CLI decides it: the selected workflow
 * is a built-in the repository doesn't define, a repository workflow extends one, or intake
 * starts one.
 */
function needsBuiltins(docs: readonly FactoryDocument[], selected: string): boolean {
  const builtin = new Set(builtinTemplates().map((t) => t.metadata.name));
  const own = new Set<string>();
  const extended: string[] = [];
  let factory: unknown;
  for (const { data } of docs) {
    if (!isRecord(data)) continue;
    if (data.kind === "Factory") factory = data;
    if (data.kind !== "WorkflowTemplate") continue;
    if (isRecord(data.metadata) && typeof data.metadata.name === "string")
      own.add(data.metadata.name);
    if (typeof data.extends === "string") extended.push(workflowName(data.extends));
  }
  const intake =
    isRecord(factory) && isRecord(factory.spec) && isRecord(factory.spec.intake)
      ? factory.spec.intake.sources
      : undefined;
  const started = (Array.isArray(intake) ? intake : []).flatMap((s) =>
    isRecord(s) && typeof s.workflow === "string" ? [workflowName(s.workflow)] : [],
  );
  return [workflowName(selected), ...extended, ...started].some(
    (name) => builtin.has(name) && !own.has(name),
  );
}

const principal = (p: Principal) => `${p.kind}:${p.id}`;

/** Who an approval policy names, in plain words. */
function describeApprovers(spec: ApprovalPolicySpec | undefined): string[] {
  if (!spec) return [];
  const out: string[] = [];
  const add = (a: ApprovalPolicySpec["approvers"], prefix = "") => {
    if (!a) return;
    for (const ref of a.static ?? []) out.push(`${prefix}${ref}`);
    if (a.resolver)
      out.push(
        `${prefix}resolver ${a.resolver}${a.with && Object.keys(a.with).length > 0 ? ` ${JSON.stringify(a.with)}` : ""}`,
      );
    if (a.policy) out.push(`${prefix}policy ${a.policy}`);
    if (a.fallback) out.push(`${prefix}fallback ${a.fallback}`);
  };
  add(spec.approvers);
  for (const group of spec.quorum ?? []) add(group.approvers, `${group.name}: `);
  return out;
}

/**
 * An approval stage's policy name. A templated name (`{{ risk.tier == 'high' ? ... }}`) is
 * rendered as the engine renders it, with the work item and the run's risk tier; a template that
 * reads more than those is shown as written.
 */
function resolvePolicy(policy: string, workItem: WorkItem | undefined, risk: RiskTier | undefined) {
  if (!isTemplate(policy) || !workItem) return policy;
  const r = renderTemplate(policy, scopeOf({ workItem, ...(risk ? { risk } : {}) }));
  return r.ok && typeof r.value === "string" ? r.value : policy;
}

/** The approvals a policy asks for, per quorum group, when the engine never opened it. */
function requiredOf(spec: ApprovalPolicySpec): ConfigRehearsalApproval["required"] {
  if (spec.quorum && spec.quorum.length > 0)
    return spec.quorum.map((q) => ({ group: q.name, count: q.count, eligible: [] }));
  return [{ group: "approvers", count: spec.count ?? 1, eligible: [] }];
}

const rec = (v: unknown): Record<string, unknown> => (isRecord(v) ? v : {});
const text = (v: unknown): string | null => (typeof v === "string" ? v : null);
const stageOf = (p: Record<string, unknown>) => {
  const s = rec(p.stage);
  return { stage: text(s.id) ?? "?", attempt: typeof s.attempt === "number" ? s.attempt : 1 };
};

/** The approval stops, gate passes, retries and risk classifications in a run's events. */
function readEvents(events: readonly FactoryEvent[], workflow: CompiledWorkflow) {
  const approvals: ConfigRehearsalApproval[] = [];
  const byId = new Map<string, ConfigRehearsalApproval>();
  const passes = new Map<string, ConfigRehearsalGatePass>();
  const gatePasses: ConfigRehearsalGatePass[] = [];
  const retries: ConfigRehearsalRetry[] = [];
  const risk: ConfigRehearsal["risk"] = [];
  let workItem: WorkItem | undefined;
  let blocked: ConfigRehearsal["blocked"] = null;
  for (const e of events) {
    const p = rec(e.payload);
    switch (e.type) {
      case "work_item.created":
        if (isRecord(p.workItem)) workItem = p.workItem as WorkItem;
        break;
      case "run.status_changed": {
        if (p.to !== "blocked") {
          blocked = null;
          break;
        }
        const at = isRecord(p.stage) ? stageOf(p) : undefined;
        blocked = {
          stage: at?.stage ?? null,
          attempt: at?.attempt ?? null,
          reason: text(p.reason) ?? "blocked",
          detail: text(p.detail) ?? "",
        };
        // An approval the engine refused to open never emits approval.requested: record the stop.
        const def = at && workflow.definition.spec.stages.find((s) => s.id === at.stage);
        const opened = approvals.some((a) => a.stage === at?.stage && a.attempt === at?.attempt);
        if (at && def?.kind === "approval" && !opened) {
          const policy = resolvePolicy(def.policy, workItem, risk.at(-1)?.tier);
          const spec = workflow.approvals[policy];
          approvals.push({
            ...at,
            policy,
            required: spec ? requiredOf(spec) : [],
            approvers: describeApprovers(spec),
            excludes: [...(spec?.exclude ?? [])],
            excluded: [],
            decision: null,
            decidedBy: null,
            blocked: blocked.detail || blocked.reason,
          });
        }
        break;
      }
      case "run.risk_classified": {
        const rule = p.rule;
        risk.push({
          tier: p.tier as RiskTier,
          previousTier: (text(p.previousTier) as RiskTier | null) ?? null,
          setBy:
            typeof rule === "number"
              ? `risk.classify[${rule}]`
              : rule === "triage"
                ? "triage"
                : "risk.default",
        });
        break;
      }
      case "approval.requested": {
        const policy = text(p.policy) ?? "?";
        const spec = workflow.approvals[policy];
        const stop: ConfigRehearsalApproval = {
          ...stageOf(p),
          policy,
          required: (Array.isArray(p.quorum) ? p.quorum : []).map((q) => {
            const g = rec(q);
            return {
              group: text(g.group) ?? "default",
              count: typeof g.required === "number" ? g.required : 1,
              eligible: (Array.isArray(g.eligible) ? g.eligible : []).map((x) =>
                principal(x as Principal),
              ),
            };
          }),
          approvers: describeApprovers(spec),
          excludes: [...(spec?.exclude ?? [])],
          excluded: (Array.isArray(p.excluded) ? p.excluded : []).map((x) =>
            principal(x as Principal),
          ),
          decision: null,
          decidedBy: null,
          blocked: null,
        };
        approvals.push(stop);
        const id = text(p.approvalId);
        if (id) byId.set(id, stop);
        break;
      }
      case "approval.decided": {
        const stop = byId.get(text(p.approvalId) ?? "");
        if (stop) {
          stop.decision = text(p.decision);
          stop.decidedBy = isRecord(e.actor) ? principal(e.actor as Principal) : null;
        }
        break;
      }
      case "approval.auto_approved": {
        const stop = byId.get(text(p.approvalId) ?? "");
        if (stop) {
          stop.decision = "auto_approved";
          stop.decidedBy = "autonomy";
        }
        break;
      }
      case "gate.result_recorded": {
        const id = text(p.passId) ?? "";
        let pass = passes.get(id);
        if (!pass) {
          pass = { ...stageOf(p), outcome: "running", stoppedAt: null, results: [] };
          passes.set(id, pass);
          gatePasses.push(pass);
        }
        pass.results.push({ gate: text(p.gate) ?? "?", result: text(p.result) ?? "?" });
        break;
      }
      case "gate.pass_completed": {
        const id = text(p.passId) ?? "";
        let pass = passes.get(id);
        if (!pass) {
          pass = { ...stageOf(p), outcome: "running", stoppedAt: null, results: [] };
          passes.set(id, pass);
          gatePasses.push(pass);
        }
        pass.outcome = text(p.outcome) ?? "?";
        pass.stoppedAt = text(p.stoppedAt);
        break;
      }
      case "stage.retry_scheduled":
        retries.push({ ...stageOf(p), cause: text(p.cause) ?? "retry", gate: text(p.gate) });
        break;
      default:
        break;
    }
  }
  return { approvals, gatePasses, retries, risk, blocked };
}

const diag = (path: string, code: string, message: string, pointer = ""): ConfigDiagnostic => ({
  severity: "error",
  path,
  pointer,
  code,
  message,
});

/**
 * Compiles the merged tree (disk plus draft) and walks the work item through the workflow.
 * `merged` is every `.factory/` file by relative path with the draft applied; `diagnostics` are
 * validation's, and any error among them stops before compiling.
 */
export async function rehearseDraft(input: {
  merged: ReadonlyMap<string, string>;
  diagnostics: ConfigDiagnostic[];
  changes: ConfigPlanChange[];
  request: ConfigRehearseRequest;
}): Promise<ConfigRehearseResponse> {
  const { merged, changes, request } = input;
  const diagnostics = [...input.diagnostics];
  const draft = changes.some((c) => c.action !== "unchanged");
  const refuse = (): ConfigRehearseResponse => ({ ok: false, diagnostics, changes, draft });

  let scenario: Scenario = {};
  if (request.scenario !== undefined && request.scenario.trim() !== "") {
    const parsed = parseScenario(request.scenario);
    if (parsed.ok) scenario = parsed.value;
    else for (const e of parsed.error) diagnostics.push(diag("(scenario)", "scenario", e));
  }
  if (diagnostics.some((d) => d.severity === "error")) return refuse();

  const documents = factoryDocuments(merged);
  const factory = documents.find((d) => isRecord(d.data) && d.data.kind === "Factory")?.data;
  const ref = request.workflow?.trim() || defaultSimulationWorkflow(factory);
  const [name, version] = ref.split("@") as [string, string | undefined];
  const compiled = await compileFactory(documents, {
    loadAgent: draftAgentLoader(merged),
    builtins: needsBuiltins(documents, ref),
  });
  if (!compiled.ok) {
    for (const e of compiled.error)
      diagnostics.push(
        diag(e.file.replace(/^\.factory\//, ""), `compile-${e.code}`, e.message, e.path),
      );
    return refuse();
  }
  const workflow = compiled.value.get(name, version === undefined ? undefined : Number(version));
  if (!workflow) {
    const names = compiled.value.workflows.map((w) => `${w.pin.name}@${w.pin.version}`).sort();
    diagnostics.push(
      diag(
        "(workflow)",
        "unknown-workflow",
        `No workflow ${ref} in .factory/workflows or the built-in templates${names.length ? ` (there are: ${names.join(", ")})` : ""}.`,
      ),
    );
    return refuse();
  }

  const labels = request.labels ?? [];
  const repo = request.repo?.trim() || defaultSimulationRepo(factory, workflow.pin) || "acme/app";
  let result: Awaited<ReturnType<typeof simulate>>;
  try {
    result = await simulate(
      workflow,
      {
        title: request.title,
        ...(request.body === undefined ? {} : { body: request.body }),
        repo,
        ...(labels.length > 0 ? { labels } : {}),
      },
      // What the live engine enforces: the real approval and budget policies.
      { policies: approvalPolicies(), budget: budgetPolicy(), ...scenario },
    );
  } catch (error) {
    diagnostics.push(
      diag("(workflow)", "simulate", error instanceof Error ? error.message : String(error)),
    );
    return refuse();
  }

  const read = readEvents(result.events, workflow);
  return {
    ok: true,
    diagnostics,
    changes,
    draft,
    rehearsal: {
      workflow: {
        name: workflow.pin.name,
        version: workflow.pin.version,
        file: workflow.source.file,
        configDigest: workflow.configDigest,
      },
      workItem: { title: request.title, labels, repo },
      risk: read.risk,
      status: result.status,
      reason: result.reason ?? null,
      blocked: result.status === "blocked" ? read.blocked : null,
      stages: result.path.map((s) => ({
        stage: s.stage.id,
        attempt: s.stage.attempt,
        kind: s.kind ?? null,
        entered: s.skipped === undefined,
        skippedReason: s.skipped ?? null,
      })),
      approvals: read.approvals,
      gatePasses: read.gatePasses,
      retries: read.retries,
      people: result.actions,
      eventCount: result.events.length,
      replayMatches: result.replayMatches,
    },
  };
}
