/**
 * Config Studio draft rehearsal (`POST /api/v0/config/rehearse`): a sample work item walks the
 * real workflow simulator over `.factory/` with the editor's unsaved files laid over it in
 * memory, and the tree reports when what is saved on disk differs from what the coordinator
 * loaded at startup.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { API_ROUTES, API_VERSION } from "@agentrail/contracts";
import { afterEach, describe, expect, it } from "vitest";
import {
  CONFIG_REHEARSE_ROUTE,
  type ConfigRehearseResponse,
  type ConfigTreeWithRevision,
  createApp,
  LOCAL_OWNER,
  memorySource,
} from "../src/index.ts";

const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const FACTORY_YAML = `apiVersion: ${API_VERSION}
kind: Factory
metadata:
  name: northwind
spec:
  pools:
    local:
      providers:
        - type: docker
          isolation: container
  routing:
    - default: local
  defaults:
    runner: default
  intake:
    sources:
      - id: shop_issues
        type: github.issue
        workflow: shop.issue-to-pr
        filter:
          repos: [northwind/shop]
`;

/** The saved workflow: the built-in issue-to-PR flow, unchanged. */
const SAVED_WORKFLOW = `apiVersion: ${API_VERSION}
kind: WorkflowTemplate
metadata: { name: shop.issue-to-pr, version: 1 }
extends: dev.issue-to-pr@1
spec: {}
`;

/** The draft: payments work is high risk, and high-risk review needs three approvals. */
const DRAFT_WORKFLOW = `apiVersion: ${API_VERSION}
kind: WorkflowTemplate
metadata: { name: shop.issue-to-pr, version: 1 }
extends: dev.issue-to-pr@1
spec:
  risk:
    classify:
      - when: "has(work.labels) && work.labels.exists(l, l == 'payments')"
        tier: high
  approvals:
    review_high:
      count: 3
`;

const RUNNER_YAML = `apiVersion: ${API_VERSION}
kind: Runner
metadata: { name: default }
spec:
  resources: { cpu: 4, memory_gb: 8 }
  verify_commands: { test: bun test, lint: bun run lint, typecheck: bun run typecheck }
`;

const WORKFLOW_PATH = "workflows/shop.issue-to-pr.yaml";

function makeWorkspace(): { dir: string; workflowFile: string } {
  const dir = mkdtempSync(join(tmpdir(), "sf-rehearse-test-"));
  temps.push(dir);
  const f = join(dir, ".factory");
  mkdirSync(join(f, "workflows"), { recursive: true });
  mkdirSync(join(f, "runners"), { recursive: true });
  writeFileSync(join(f, "factory.yaml"), FACTORY_YAML);
  writeFileSync(join(f, "runners", "default.yaml"), RUNNER_YAML);
  writeFileSync(join(f, WORKFLOW_PATH), SAVED_WORKFLOW);
  return { dir, workflowFile: join(f, WORKFLOW_PATH) };
}

/** The first compile loads the CEL Wasm module; a cold start can pass the 5 s default. */
const ENGINE_TIMEOUT = 30_000;

const ORIGIN = "http://127.0.0.1:43110";
const headers = { host: "127.0.0.1:43110", origin: ORIGIN, "content-type": "application/json" };

function app(dir: string) {
  return createApp({
    source: memorySource(),
    version: "0.2.0",
    me: LOCAL_OWNER,
    port: () => 43110,
    configStudio: { factoryDir: dir },
  });
}

async function rehearse(
  server: ReturnType<typeof app>,
  body: Record<string, unknown>,
): Promise<{ status: number; json: ConfigRehearseResponse }> {
  const res = await server.fetch(
    new Request(`${ORIGIN}${CONFIG_REHEARSE_ROUTE}`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    }),
  );
  return { status: res.status, json: (await res.json()) as ConfigRehearseResponse };
}

const path = (r: ConfigRehearseResponse) =>
  (r.rehearsal?.stages ?? []).map((s) => (s.entered ? `${s.stage}#${s.attempt}` : `(${s.stage})`));

describe("Config Studio draft rehearsal", () => {
  it(
    "an unsaved risk and approval rule changes the approval stops, and disk is untouched",
    async () => {
      const { dir, workflowFile } = makeWorkspace();
      const server = app(dir);
      const sample = { title: "Fix checkout rounding", labels: ["payments"] };

      // What is saved: payments work is low risk, so the plan is skipped and one reviewer decides.
      const saved = await rehearse(server, sample);
      expect(saved.status).toBe(200);
      expect(saved.json.diagnostics).toEqual([]);
      expect(saved.json.ok).toBe(true);
      expect(saved.json.draft).toBe(false);
      const before = saved.json.rehearsal;
      expect(before?.workflow).toMatchObject({
        name: "shop.issue-to-pr",
        version: 1,
        file: `.factory/${WORKFLOW_PATH}`,
      });
      // The repository comes from the intake source for this workflow.
      expect(before?.workItem).toEqual({
        title: "Fix checkout rounding",
        labels: ["payments"],
        repo: "northwind/shop",
      });
      expect(before?.risk.at(-1)?.tier).toBe("low");
      expect(path(saved.json).slice(0, 4)).toEqual([
        "triage#1",
        "(plan)",
        "(plan_review)",
        "implement#1",
      ]);
      expect(before?.stages.find((s) => s.stage === "plan")?.skippedReason).toBe("when_false");
      expect(before?.approvals.map((a) => [a.stage, a.policy])).toEqual([["review", "review"]]);
      expect(before?.approvals[0]?.required.reduce((n, q) => n + q.count, 0)).toBe(1);
      expect(before?.approvals[0]?.approvers).toEqual(["resolver codeowners"]);
      expect(before?.status).toBe("succeeded");

      // The draft: the new risk rule makes it high risk, so the plan is reviewed and the
      // high-risk review policy, raised to three approvals by the draft, applies.
      const drafted = await rehearse(server, {
        ...sample,
        files: [{ path: WORKFLOW_PATH, content: DRAFT_WORKFLOW }],
      });
      expect(drafted.status).toBe(200);
      expect(drafted.json.diagnostics).toEqual([]);
      expect(drafted.json.ok).toBe(true);
      expect(drafted.json.draft).toBe(true);
      expect(drafted.json.changes).toEqual([
        expect.objectContaining({ path: WORKFLOW_PATH, action: "update" }),
      ]);
      const after = drafted.json.rehearsal;
      expect(after?.risk.at(-1)).toMatchObject({ tier: "high", setBy: "risk.classify[0]" });
      expect(path(drafted.json).slice(0, 4)).toEqual([
        "triage#1",
        "plan#1",
        "plan_review#1",
        "implement#1",
      ]);
      expect(after?.approvals.map((a) => [a.stage, a.policy])).toEqual([
        ["plan_review", "plan_review"],
        ["review", "review_high"],
      ]);
      const review = after?.approvals.find((a) => a.stage === "review");
      expect(review?.required.reduce((n, q) => n + q.count, 0)).toBe(3);
      expect(review?.approvers).toEqual(["resolver codeowners"]);
      expect(review?.excludes).toEqual(["requester", "run_initiator", "agent", "last_pusher"]);
      // With no CODEOWNERS file only the owner can review, so three approvals can't be met: the
      // rehearsal shows the draft would block every payments change at review.
      expect(review?.blocked).toContain(
        "approval policy review_high can't be satisfied: group approvers needs 3 approvers but 1 is eligible",
      );
      expect(after?.status).toBe("blocked");
      expect(after?.blocked).toMatchObject({ stage: "review", reason: "policy_denied" });

      // Nothing was written: the saved file is as it was, and the running revision still matches.
      expect(readFileSync(workflowFile, "utf8")).toBe(SAVED_WORKFLOW);
      const tree = (await (
        await server.fetch(new Request(`${ORIGIN}${API_ROUTES.configTree}`, { headers }))
      ).json()) as ConfigTreeWithRevision;
      expect(tree.revision?.inSync).toBe(true);
      expect(tree.revision?.changedPaths).toEqual([]);
    },
    ENGINE_TIMEOUT,
  );

  it(
    "a scenario's failed gate pass shows as a retry and a second gate pass",
    async () => {
      const { dir } = makeWorkspace();
      const { status, json } = await rehearse(app(dir), {
        title: "Fix checkout rounding",
        scenario: "gates: [failed, satisfied]\n",
      });
      expect(status).toBe(200);
      expect(json.ok).toBe(true);
      const r = json.rehearsal;
      expect(r?.retries).toEqual([
        // The retry is the stage's next attempt, sent back by the gate that failed.
        { stage: "implement", attempt: 2, cause: "gate_failed", gate: "protected_paths" },
      ]);
      const implementPasses = r?.gatePasses.filter((p) => p.stage === "implement") ?? [];
      expect(implementPasses.map((p) => p.outcome)).toEqual(["failed", "satisfied"]);
      expect(path(json)).toContain("implement#2");
    },
    ENGINE_TIMEOUT,
  );

  it(
    "rehearses a repository that declares worktree hooks",
    async () => {
      const { dir } = makeWorkspace();
      writeFileSync(join(dir, ".factory", "worktree.yaml"), "postCreate:\n  - bun install\n");
      const { json } = await rehearse(app(dir), { title: "Fix checkout rounding" });
      expect(json.diagnostics).toEqual([]);
      expect(json.ok).toBe(true);

      // A document saved under that name would be filed by its kind, so it is still checked.
      const disguised = await rehearse(app(dir), {
        title: "Fix checkout rounding",
        files: [{ path: "worktree.yaml", content: RUNNER_YAML.replace("spec:", "spec: 1 #") }],
      });
      expect(disguised.json.ok).toBe(false);
      expect(disguised.json.diagnostics[0]).toMatchObject({ path: "worktree.yaml" });
    },
    ENGINE_TIMEOUT,
  );

  it(
    "reports draft and scenario errors instead of rehearsing",
    async () => {
      const { dir } = makeWorkspace();
      const server = app(dir);

      const broken = await rehearse(server, {
        title: "Fix checkout rounding",
        files: [{ path: WORKFLOW_PATH, content: "kind: [" }],
      });
      expect(broken.status).toBe(200);
      expect(broken.json.ok).toBe(false);
      expect(broken.json.rehearsal).toBeUndefined();
      expect(broken.json.diagnostics).toEqual([
        expect.objectContaining({ path: WORKFLOW_PATH, code: "parse-error" }),
      ]);

      const badScenario = await rehearse(server, {
        title: "Fix checkout rounding",
        scenario: "gates: [maybe]\n",
      });
      expect(badScenario.json.ok).toBe(false);
      expect(badScenario.json.diagnostics[0]).toMatchObject({
        path: "(scenario)",
        code: "scenario",
      });

      const unknown = await rehearse(server, { title: "Fix it", workflow: "nope.flow" });
      expect(unknown.json.ok).toBe(false);
      expect(unknown.json.diagnostics[0]).toMatchObject({ code: "unknown-workflow" });

      const noTitle = await rehearse(server, { labels: ["payments"] });
      expect(noTitle.status).toBe(400);
    },
    ENGINE_TIMEOUT,
  );

  it("the tree reports files saved on disk since the coordinator loaded .factory/", async () => {
    const { dir, workflowFile } = makeWorkspace();
    const server = app(dir);
    const readTree = async () =>
      (await (
        await server.fetch(new Request(`${ORIGIN}${API_ROUTES.configTree}`, { headers }))
      ).json()) as ConfigTreeWithRevision;

    const first = await readTree();
    expect(first.revision).toMatchObject({ inSync: true, changedPaths: [] });
    expect(first.revision?.running).toBe(first.revision?.saved);

    writeFileSync(workflowFile, DRAFT_WORKFLOW);
    writeFileSync(join(dir, ".factory", "workflows", "extra.yaml"), SAVED_WORKFLOW);
    const second = await readTree();
    expect(second.revision?.inSync).toBe(false);
    expect(second.revision?.running).toBe(first.revision?.running);
    expect(second.revision?.saved).not.toBe(first.revision?.running);
    expect(second.revision?.changedPaths).toEqual(["workflows/extra.yaml", WORKFLOW_PATH]);
  });

  it("no revision without a .factory/ directory", async () => {
    const server = createApp({
      source: memorySource(),
      version: "0.2.0",
      me: LOCAL_OWNER,
      port: () => 43110,
      configStudio: { writable: false },
    });
    const tree = (await (
      await server.fetch(new Request(`${ORIGIN}${API_ROUTES.configTree}`, { headers }))
    ).json()) as ConfigTreeWithRevision;
    expect(tree.revision).toBeUndefined();
  });
});
