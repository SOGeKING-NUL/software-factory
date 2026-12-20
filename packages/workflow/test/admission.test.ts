/**
 * Budget admission at run start (ADR-0019 §6, P2-40a): the transaction that records `run.created`
 * admits the run under its spend windows over the budget book read in that transaction, and
 * records `budget.reserved`, or blocks it `budget_exceeded` with `blocked.budget`; the
 * reservation is released in the transaction of the run's final status. Conditions 3 (two at
 * once, here on SQLite and, with SF_TEST_POSTGRES_URL, on Postgres), 5 (release is exact) and
 * 6 (override is scoped).
 *
 * The budget policy's `admit` is @agentrail/budgets' own (imported by path: budgets depends on
 * this package). The team's directory is @agentrail/directory's domain; the team policy is a
 * fake of P2-47's domain (policy-fixture.ts).
 */
import { approvalPolicies } from "@agentrail/approvals";
import { admit } from "@agentrail/budgets";
import type {
  BudgetReservedPayload,
  DirectoryAuthentication,
  FactoryEvent,
  GithubIdentity,
  Principal,
  Role,
  RunActionRequest,
  TeamPolicySpec,
} from "@agentrail/contracts";
import {
  type DirectorySnapshot,
  directoryDomain,
  directoryView,
  type TeamCommand,
} from "@agentrail/directory";
import type { EventStore } from "@agentrail/store";
import { describe, expect, it } from "vitest";
import { backends, withStores } from "../../core/test/stores.ts";
import {
  type ApprovalPolicies,
  type BudgetPolicy,
  compileFactory,
  createCoordinator,
  digestOf,
  type RunCommand,
  runStream,
  simpleBudgetPolicy,
  userActor,
  type WorkflowEngineOptions,
} from "../src/index.ts";
import {
  factoryYaml,
  loadAgent,
  owner,
  requester,
  runnerYaml,
  type SetupOptions,
  START,
  setup,
} from "./fixture.ts";

const DAY = 86_400_000;

import { document, policyOption } from "./policy-fixture.ts";

const admitting: BudgetPolicy = { ...simpleBudgetPolicy(), admit };

const ofType = <T extends FactoryEvent["type"]>(events: FactoryEvent[], type: T) =>
  events.filter((e): e is Extract<FactoryEvent, { type: T }> => e.type === type);

async function factoryWith(budgets?: Record<string, unknown>, policy?: TeamPolicySpec) {
  const doc = document(policy ?? {});
  const compiled = await compileFactory(
    [factoryYaml(budgets === undefined ? {} : { budgets }), runnerYaml],
    {
      loadAgent,
      ...(policy === undefined
        ? {}
        : {
            teamPolicy: {
              version: 1,
              digest: digestOf(doc),
              policy: doc,
            },
          }),
    },
  );
  if (!compiled.ok) throw new Error(JSON.stringify(compiled.error));
  return compiled.value;
}

/** Solo mode with admission: the repository's own budgets. The estimate is $2 a run. */
async function solo(budgets: Record<string, unknown>, extra: SetupOptions = {}) {
  return setup({ factory: await factoryWith(budgets), budget: admitting, ...extra });
}

// ─── Team mode ──────────────────────────────────────────────────────────────────────────────

const person = (id: string): Principal => ({ kind: "user", id });
const github = (login: string, id: number): GithubIdentity & { id: number } => ({
  kind: "github",
  login,
  id,
});
const OLIVIA = person("olivia.owner");
const PRIYA = person("priya.patel");
const MAX = person("max.maintainer");
const PROOF = {
  olivia: github("olivia", 1),
  priya: github("priya", 2),
  max: github("max", 4),
  socket: { kind: "owner_socket" },
} as const satisfies Record<string, DirectoryAuthentication>;

const directoryOption: NonNullable<WorkflowEngineOptions["directory"]> = {
  domain: directoryDomain(),
  view: (views) =>
    views.directory ? directoryView(views.directory as DirectorySnapshot) : undefined,
  approvals: (directory) => approvalPolicies({ directory }) as ApprovalPolicies,
};

async function team(
  options: {
    budgets?: Record<string, unknown>;
    groupBudgets?: { daily?: { maxCostUsd: number }; monthly?: { maxCostUsd: number } };
    policy?: TeamPolicySpec;
    store?: EventStore;
  } = {},
) {
  const t = await setup({
    factory: await factoryWith(options.budgets, options.policy),
    budget: admitting,
    ...(options.store ? { store: options.store } : {}),
    engine: { directory: directoryOption, ...policyOption() },
  });
  let keys = 0;
  const admin = async (command: TeamCommand) => {
    const result = await t.engine.core.handle({
      key: `directory:${++keys}`,
      stream: "directory",
      actor: userActor(OLIVIA),
      body: { ...command, authenticatedBy: PROOF.socket } as never,
    });
    if (!result.ok) throw new Error(result.error);
  };
  await admin({ kind: "initialize", id: OLIVIA.id, github: { ...PROOF.olivia } });
  const add = (who: Principal, roles: Role[], identities: GithubIdentity[]) =>
    admin({ kind: "add_user", user: { id: who.id, roles, identities } });
  await add(PRIYA, ["requester"], [PROOF.priya]);
  await add(MAX, ["maintainer"], [PROOF.max]);
  await admin({
    kind: "put_group",
    group: {
      id: "platform",
      members: [MAX.id],
      repos: ["acme/*"],
      ...(options.groupBudgets === undefined ? {} : { budgets: options.groupBudgets }),
    },
  });
  if (options.policy !== undefined) {
    const result = await t.engine.core.handle({
      key: `policy:${++keys}`,
      stream: "team_policy",
      actor: userActor(OLIVIA),
      body: { type: "set", policy: document(options.policy) } as never,
    });
    if (!result.ok) throw new Error(result.error);
  }
  const act = async (
    runId: string,
    action: RunActionRequest,
    actor: Principal,
    proof?: DirectoryAuthentication,
  ) => {
    const body: RunCommand = {
      type: "action",
      action,
      actor,
      ...(proof ? { authenticatedBy: proof } : {}),
    };
    const preview = await t.engine.preview(runId, body, userActor(actor));
    if ("refusal" in preview) return preview.refusal.code;
    const result = await t.engine.handle({
      key: `action:${++keys}`,
      stream: runStream(runId),
      actor: userActor(actor),
      body: body as never,
    });
    if (!result.ok) throw new Error(result.error);
    return "ok";
  };
  const submit = (key: string) =>
    t.submit({ requester: PRIYA, dedupeKey: `acme/app#${key}`, title: `Work ${key}` });
  return { t, act, submit, admin };
}

const reserved = async (t: Awaited<ReturnType<typeof setup>>, runId: string) =>
  ofType(await t.events(runId), "budget.reserved").map((e) => e.payload);

describe("admission in the start transaction", () => {
  it("reserves the estimate, capped by the run's limit, in the transaction that creates the run", async () => {
    const t = await solo({ daily: { max_cost_usd: 30 } });
    const runId = await t.submit();
    const events = await t.events(runId);
    const types = events.map((e) => e.type);
    expect(types.slice(0, 3)).toEqual(["work_item.created", "run.created", "budget.reserved"]);
    // One transaction: the submit's receipt names all three.
    const receipt = await t.store.transaction((tx) => tx.get("receipt", "submit:acme/app#42:d-1"));
    expect(JSON.parse(receipt ?? "{}").events.slice(0, 3)).toEqual(
      events.slice(0, 3).map((e) => e.id),
    );
    expect(ofType(events, "budget.reserved")[0]?.payload).toEqual({
      runId,
      usd: 2,
      basis: "estimate",
      scopes: [{ kind: "factory" }],
    } satisfies BudgetReservedPayload);
    expect((await t.view(runId)).budget).toEqual({ usd: 2, basis: "estimate" });
    expect(await t.checkLog()).toMatchObject({ matches: true, differing: [] });
  });

  it("holds the run's own limit when there is no estimate, and nothing with neither", async () => {
    const t = await solo({ daily: { max_cost_usd: 30 } });
    const noEstimate = {
      estimate: () => ({
        usd: { low: 0, expected: 0, high: 0 },
        minutes: { low: 0, expected: 0, high: 0 },
        basis: { kind: "prices" as const, note: "no prices" },
        byStage: [],
      }),
    };
    const coordinator = createCoordinator({
      engine: t.engine,
      factory: t.factory,
      estimator: noEstimate,
      scheduler: t.scheduler,
    });
    const r = await coordinator.submitWorkItem(t.request({ dedupeKey: "acme/app#limit" }));
    if (!r.ok) throw new Error(r.error.message);
    // dev.issue-to-pr's own max_cost_usd is 15.
    expect(await reserved(t, r.value.runId)).toEqual([
      { runId: r.value.runId, usd: 15, basis: "run_limit", scopes: [{ kind: "factory" }] },
    ]);
  });

  it("blocks a run that doesn't fit, naming the window, owned by the window's owner, until its end", async () => {
    const t = await solo({ daily: { max_cost_usd: 3 } });
    const first = await t.submit({ dedupeKey: "acme/app#1" });
    const second = await t.submit({ dedupeKey: "acme/app#2" });
    expect(await reserved(t, first)).toHaveLength(1);
    expect(await reserved(t, second)).toEqual([]);
    const v = await t.view(second);
    expect(v.status).toBe("blocked");
    expect(v.current).toMatchObject({
      kind: "blocked",
      reason: "budget_exceeded",
      budget: {
        scope: { kind: "factory" },
        window: "daily",
        limitUsd: 3,
        spentUsd: 0,
        reservedUsd: 2,
        expectedUsd: 2,
        endsAt: "2026-11-26T00:00:00.000Z",
      },
    });
    const blocked = ofType(await t.events(second), "run.status_changed").at(-1)?.payload;
    expect(blocked?.detail).toBe(
      "acme/app's daily budget is $3.00: $0.00 is spent and open runs hold $2.00, so this run's estimate of $2.00 doesn't fit. A maintainer can raise it in factory.yaml, or start the run over budget. It is admitted again on its own when the window ends (2026-11-26T00:00:00.000Z).",
    );
    expect(blocked?.waiting).toEqual({ owner, deadline: "2026-11-26T00:00:00.000Z" });
    // No stage started.
    expect((await t.types(second)).includes("stage.started")).toBe(false);
    expect(await t.checkLog()).toMatchObject({ matches: true });
  });

  it("admits a refused run again on a retry, and at the window's end", async () => {
    const t = await solo({ daily: { max_cost_usd: 3 } });
    const first = await t.submit({ dedupeKey: "acme/app#1" });
    const second = await t.submit({ dedupeKey: "acme/app#2" });
    // A retry by the requester, while the first run still holds its estimate: refused again.
    expect((await t.act(second, { kind: "retry" }, requester)).ok).toBe(true);
    expect((await t.view(second)).current).toMatchObject({ reason: "budget_exceeded" });
    // The first run ends; the next retry fits.
    expect((await t.act(first, { kind: "cancel" }, requester)).ok).toBe(true);
    expect((await t.act(second, { kind: "retry" }, requester)).ok).toBe(true);
    expect(await reserved(t, second)).toHaveLength(1);
    expect((await t.view(second)).status).not.toBe("blocked");

    // At the window's end, the timer admits a blocked run by the same rule.
    const u = await solo({ daily: { max_cost_usd: 3 } });
    const a = await u.submit({ dedupeKey: "acme/app#a" });
    const b = await u.submit({ dedupeKey: "acme/app#b" });
    expect((await u.view(b)).status).toBe("blocked");
    expect(a).not.toBe(b);
    u.clock.now = Date.parse("2026-11-26T00:00:00.000Z");
    // The first run's hold is still open (it hasn't finished), and today has no spend: it fits
    // once yesterday's window is gone only if the hold left room; cancel it to make room.
    expect((await u.act(a, { kind: "cancel" }, requester)).ok).toBe(true);
    while (await u.engine.core.fireTimer()) {}
    expect(await reserved(u, b)).toHaveLength(1);
    expect((await u.view(b)).status).not.toBe("blocked");
  });
});

describe("release is exact (ADR-0019 condition 5)", () => {
  it("releases every reservation once, in the transaction of the final status", async () => {
    const t = await solo({ monthly: { max_cost_usd: 100 } }, { costUsd: 0.25 });
    const done = await t.submit({ dedupeKey: "acme/app#done" });
    await t.drain();
    await t.decide(done, "approve");
    await t.drain();
    expect((await t.view(done)).status).toBe("succeeded");
    const canceled = await t.submit({ dedupeKey: "acme/app#canceled" });
    await t.act(canceled, { kind: "cancel" }, requester);
    for (const runId of [done, canceled]) {
      const events = await t.events(runId);
      const released = ofType(events, "budget.released");
      expect(released).toHaveLength(1);
      // In the same transaction as the final status: the next event.
      const at = events.findIndex((e) => e.type === "budget.released");
      expect(events[at + 1]?.type).toBe("run.status_changed");
      expect(events[at + 1]?.id.split(":")[0]).toBe(events[at]?.id.split(":")[0]);
    }
    const spent = ofType(await t.events(done), "budget.released")[0]?.payload;
    expect(spent?.usd).toBe(2);
    expect(spent?.spentUsd).toBeGreaterThan(0);
    // The book holds nothing for them now; their spend stays in the month.
    const book = await t.engine.budgetBook();
    expect(book.reservations()).toEqual([]);
    expect(book.spend({ start: 0, end: Number.MAX_SAFE_INTEGER }).map((d) => d.runId)).toEqual([
      done,
    ]);
    expect(await t.checkLog()).toMatchObject({ matches: true });
  });

  it("releases exactly once across a coordinator restart", async () => {
    const first = await solo({ monthly: { max_cost_usd: 100 } });
    const runId = await first.submit();
    await first.drain();
    expect((await first.view(runId)).status).toBe("awaiting_approval");
    // A new engine, scheduler and coordinator on the same store and blobs.
    const again = await solo(
      { monthly: { max_cost_usd: 100 } },
      { store: first.store, blobs: first.blobs, clock: first.clock },
    );
    expect((await again.engine.budgetBook()).reservations().map((r) => r.runId)).toEqual([runId]);
    await again.decide(runId, "approve");
    await again.drain();
    expect((await again.view(runId)).status).toBe("succeeded");
    expect(ofType(await again.events(runId), "budget.released")).toHaveLength(1);
    expect((await again.engine.budgetBook()).reservations()).toEqual([]);
  });

  it("releases nothing for a run that never reserved", async () => {
    const t = await solo({ daily: { max_cost_usd: 3 } });
    await t.submit({ dedupeKey: "acme/app#1" });
    const blocked = await t.submit({ dedupeKey: "acme/app#2" });
    await t.act(blocked, { kind: "cancel" }, requester);
    expect(ofType(await t.events(blocked), "budget.released")).toEqual([]);
  });
});

describe("one membership decision per reservation (P2-R1 H5)", () => {
  it("holds and spends a regrouped run's retry against the groups that admitted it, after a restart too", async () => {
    // The platform group owns the repository and has $1 a day: the first run doesn't fit.
    const { t, act, submit, admin } = await team({ groupBudgets: { daily: { maxCostUsd: 1 } } });
    const first = await submit("1");
    expect((await t.view(first)).current).toMatchObject({
      reason: "budget_exceeded",
      budget: { scope: { kind: "group", id: "platform" } },
    });
    // The repository moves to the web group, with $3 a day; the first run is retried.
    await admin({
      kind: "put_group",
      group: {
        id: "platform",
        members: [MAX.id],
        repos: ["other/*"],
        budgets: { daily: { maxCostUsd: 1 } },
      },
    });
    await admin({
      kind: "put_group",
      group: {
        id: "web",
        members: [MAX.id],
        repos: ["acme/*"],
        budgets: { daily: { maxCostUsd: 3 } },
      },
    });
    expect(await act(first, { kind: "retry" }, PRIYA, PROOF.priya)).toBe("ok");
    expect((await reserved(t, first))[0]?.scopes).toContainEqual({ kind: "group", id: "web" });
    // A second run fits alone ($2 of $3), not beside the first's hold: web's window holds it.
    const second = await submit("2");
    expect((await t.view(second)).current).toMatchObject({
      reason: "budget_exceeded",
      budget: { scope: { kind: "group", id: "web" }, reservedUsd: 2, spentUsd: 0 },
    });

    // The first run spends ($0.25 a stage) and waits for its review; after a restart, web's
    // window counts both what it spent and what it still holds.
    await t.drain();
    const restarted = await setup({
      factory: t.factory,
      store: t.store,
      blobs: t.blobs,
      clock: t.clock,
      budget: admitting,
      engine: { directory: directoryOption, ...policyOption() },
    });
    const third = await restarted.submit({
      requester: PRIYA,
      dedupeKey: "acme/app#3",
      title: "Work 3",
    });
    expect((await restarted.view(third)).current).toMatchObject({
      reason: "budget_exceeded",
      budget: { scope: { kind: "group", id: "web" }, spentUsd: 0.5, reservedUsd: 1.5 },
    });
    expect((await restarted.checkLog()).matches).toBe(true);
  });
});

describe("every owning group, limited or not, on the reservation (P2-R1b 4)", () => {
  it("counts a retried run in an owning group that had no limit at its admission, once that group gains one, after a restart", async () => {
    // The platform group owns the repository and has $1 a day: the first run doesn't fit.
    const { t, act, submit, admin } = await team({ groupBudgets: { daily: { maxCostUsd: 1 } } });
    const first = await submit("1");
    expect((await t.view(first)).current).toMatchObject({
      reason: "budget_exceeded",
      budget: { scope: { kind: "group", id: "platform" } },
    });
    // The group's limit is lifted, so the retry admits the run with no limited group scope; the
    // group still owns the repository.
    await admin({
      kind: "put_group",
      group: { id: "platform", members: [MAX.id], repos: ["acme/*"] },
    });
    expect(await act(first, { kind: "retry" }, PRIYA, PROOF.priya)).toBe("ok");
    const [held] = await reserved(t, first);
    expect(held?.scopes).not.toContainEqual({ kind: "group", id: "platform" });
    expect(held?.groups).toEqual(["platform"]);
    // The run spends ($0.25 a stage) and waits for its review.
    await t.drain();

    // The group gains a limit of $3 a day, and the coordinator restarts on the same store.
    await admin({
      kind: "put_group",
      group: {
        id: "platform",
        members: [MAX.id],
        repos: ["acme/*"],
        budgets: { daily: { maxCostUsd: 3 } },
      },
    });
    const restarted = await setup({
      factory: t.factory,
      store: t.store,
      blobs: t.blobs,
      clock: t.clock,
      budget: admitting,
      engine: { directory: directoryOption, ...policyOption() },
    });
    // A second run fits alone ($2 of $3), not beside what the first spent and still holds.
    const second = await restarted.submit({
      requester: PRIYA,
      dedupeKey: "acme/app#2",
      title: "Work 2",
    });
    expect((await restarted.view(second)).current).toMatchObject({
      reason: "budget_exceeded",
      budget: { scope: { kind: "group", id: "platform" }, spentUsd: 0.5, reservedUsd: 1.5 },
    });
    expect((await restarted.checkLog()).matches).toBe(true);
  });

  it("records every owning group on an admission in its creation transaction, and none in solo mode", async () => {
    const { t, submit } = await team();
    const runId = await submit("groups");
    expect((await reserved(t, runId))[0]?.groups).toEqual(["platform"]);
    const s = await solo({});
    const soloRun = await s.submit();
    expect((await reserved(s, soloRun))[0]).not.toHaveProperty("groups");
  });
});

describe("a refused run keeps its basis (P2-R1 L4)", () => {
  it("records the same basis when admitted on a retry as when admitted at once", async () => {
    // An estimate over the run's own limit ($15) is capped at it, and is still an estimate.
    const capped = await solo({ daily: { max_cost_usd: 20 } }, { expectedUsd: 40 });
    const first = await capped.submit({ dedupeKey: "acme/app#1" });
    const second = await capped.submit({ dedupeKey: "acme/app#2" });
    expect((await reserved(capped, first))[0]).toMatchObject({ usd: 15, basis: "estimate" });
    expect((await capped.view(second)).current).toMatchObject({ reason: "budget_exceeded" });
    expect((await capped.act(first, { kind: "cancel" }, requester)).ok).toBe(true);
    expect((await capped.act(second, { kind: "retry" }, requester)).ok).toBe(true);
    expect((await reserved(capped, second))[0]).toMatchObject({ usd: 15, basis: "estimate" });

    // A real estimate of $0, refused because the window is already spent past its limit.
    const zero = await solo({ daily: { max_cost_usd: 0.4 } }, { expectedUsd: 0, costUsd: 0.25 });
    const spender = await zero.submit({ dedupeKey: "acme/app#a" });
    expect((await reserved(zero, spender))[0]).toMatchObject({ usd: 0, basis: "estimate" });
    await zero.drain();
    const late = await zero.submit({ dedupeKey: "acme/app#b" });
    expect((await zero.view(late)).current).toMatchObject({
      reason: "budget_exceeded",
      budget: { expectedUsd: 0 },
    });
    // The next day's window admits it, by the timer, as the estimate it was.
    zero.clock.now = Date.parse("2026-11-26T00:00:00.000Z");
    while (await zero.engine.core.fireTimer()) {}
    expect((await reserved(zero, late))[0]).toMatchObject({ usd: 0, basis: "estimate" });
    expect((await zero.checkLog()).matches).toBe(true);
  });
});

describe("two runs at once (ADR-0019 condition 3)", () => {
  for (const kind of backends)
    it(`admits exactly one of two that fit alone but not together, on ${kind}`, async () => {
      await withStores(kind, async (open) => {
        const store = await open();
        try {
          const t = await solo({ daily: { max_cost_usd: 3 } }, { store });
          const [a, b] = await Promise.all([
            t.submit({ dedupeKey: "acme/app#a", title: "A" }),
            t.submit({ dedupeKey: "acme/app#b", title: "B" }),
          ]);
          const views = [await t.view(a), await t.view(b)];
          const admitted = views.filter((v) => v.budget !== undefined);
          const refused = views.filter((v) => v.current.kind === "blocked");
          expect(admitted).toHaveLength(1);
          expect(refused).toHaveLength(1);
          expect(refused[0]?.current).toMatchObject({
            reason: "budget_exceeded",
            budget: { scope: { kind: "factory" }, window: "daily", reservedUsd: 2 },
          });
        } finally {
          await store.close();
        }
      });
    });
});

describe("two coordinators' engines on one Postgres database (ADR-0019 condition 3)", () => {
  // Two engines, each with its own connection pool, submitting at once, several times over:
  // each start transaction takes the store's transaction lock and reads the book after it.
  const postgres = (backends as readonly string[]).includes("postgres");
  (postgres ? it : it.skip)(
    "admits exactly one of each pair that fits alone but not together (needs SF_TEST_POSTGRES_URL)",
    async () => {
      await withStores("postgres", async (open) => {
        const [one, two] = [await open(), await open()];
        try {
          const clock = { now: START };
          const a = await solo({ daily: { max_cost_usd: 3 } }, { store: one, clock });
          const b = await solo({ daily: { max_cost_usd: 3 } }, { store: two, clock });
          for (let round = 0; round < 4; round++) {
            clock.now = START + round * DAY;
            const [x, y] = await Promise.all([
              a.submit({ dedupeKey: `acme/app#a${round}`, title: `A${round}` }),
              b.submit({ dedupeKey: `acme/app#b${round}`, title: `B${round}` }),
            ]);
            const views = [await a.view(x), await a.view(y)];
            expect(
              views.filter((v) => v.budget !== undefined),
              `round ${round}`,
            ).toHaveLength(1);
            expect(
              views.filter((v) => v.current.kind === "blocked"),
              `round ${round}`,
            ).toHaveLength(1);
            // An open run holds its estimate whatever the day: end both before the next round.
            for (const v of views)
              expect((await a.act(v.runId, { kind: "cancel" }, requester)).ok).toBe(true);
          }
        } finally {
          await one.close();
          await two.close();
        }
      });
    },
  );
});

describe("team mode", () => {
  it("records the groups owning the repository on run.created, and none in solo mode", async () => {
    const { t, submit } = await team();
    const runId = await submit("groups");
    expect(ofType(await t.events(runId), "run.created")[0]?.payload.groups).toEqual(["platform"]);
    const s = await solo({});
    const soloRun = await s.submit();
    expect(ofType(await s.events(soloRun), "run.created")[0]?.payload).not.toHaveProperty("groups");
  });

  it("checks the group's budget and the team's, and names the window's owner", async () => {
    const { t, submit } = await team({ groupBudgets: { daily: { maxCostUsd: 3 } } });
    await submit("1");
    const second = await submit("2");
    expect((await t.view(second)).current).toMatchObject({
      budget: { scope: { kind: "group", id: "platform" }, window: "daily" },
    });
    expect(ofType(await t.events(second), "run.status_changed").at(-1)?.payload.detail).toContain(
      "An admin can raise the group's budget",
    );
    const policy = await team({ policy: { budgets: { monthly: { max_cost_usd: 3 } } } });
    await policy.submit("1");
    const over = await policy.submit("2");
    expect((await policy.t.view(over)).current).toMatchObject({
      budget: { scope: { kind: "team" }, window: "monthly", limitUsd: 3 },
    });
    // The run pins the policy, and it reserves against the team scope.
    const created = ofType(await policy.t.events(over), "run.created")[0]?.payload;
    expect(created?.teamPolicy?.version).toBe(1);
  });
});

describe("an over-budget retry (ADR-0019 condition 6)", () => {
  it("admits past the window it names, by its owner only; a requester's is refused", async () => {
    const { t, act, submit } = await team({ budgets: { daily: { max_cost_usd: 3 } } });
    await submit("1");
    const second = await submit("2");
    const why = "The release needs this fix today.";
    const overBudget = (reason: string): RunActionRequest => ({
      kind: "retry",
      overBudget: { reason },
    });
    // The requester may retry, but not start it over budget.
    expect(await act(second, overBudget(why), PRIYA, PROOF.priya)).toBe("not_eligible");
    expect(await act(second, { kind: "retry" }, PRIYA, PROOF.priya)).toBe("ok");
    expect((await t.view(second)).current).toMatchObject({ reason: "budget_exceeded" });
    // A reason is needed.
    expect(await act(second, overBudget("too short"), MAX, PROOF.max)).toBe("reason_required");
    expect(await act(second, overBudget("x".repeat(2001)), MAX, PROOF.max)).toBe(
      "invalid_decision",
    );
    // A maintainer owns the repository's windows.
    expect(await act(second, overBudget(why), MAX, PROOF.max)).toBe("ok");
    expect(await reserved(t, second)).toEqual([
      {
        runId: second,
        usd: 2,
        basis: "estimate",
        scopes: [{ kind: "factory" }],
        // The owning group, which has no limit: still the run's membership (P2-R1b 4).
        groups: ["platform"],
        override: { scope: { kind: "factory" }, window: "daily", reason: why },
      },
    ]);
    // Recorded by the person who overrode it.
    expect(ofType(await t.events(second), "budget.reserved")[0]?.actor).toEqual(userActor(MAX));
    // It still holds its estimate in the window it was admitted past: a third run sees it.
    const third = await submit("3");
    expect((await t.view(third)).current).toMatchObject({
      budget: { scope: { kind: "factory" }, window: "daily", reservedUsd: 4 },
    });
  });

  it("leaves another owner's window refusing: only its owner passes it", async () => {
    const { t, act, submit } = await team({
      budgets: { workflows: { "dev.issue-to-pr": { daily: { max_cost_usd: 3 } } } },
      groupBudgets: { monthly: { maxCostUsd: 3 } },
    });
    await submit("1");
    const second = await submit("2");
    const action: RunActionRequest = {
      kind: "retry",
      overBudget: { reason: "The release needs this fix today." },
    };
    // The workflow's window comes before the group's.
    expect((await t.view(second)).current).toMatchObject({
      budget: { scope: { kind: "workflow", name: "dev.issue-to-pr" }, window: "daily" },
    });
    // The maintainer passes the workflow's window; the group's, an admin's, still refuses.
    expect(await act(second, action, MAX, PROOF.max)).toBe("ok");
    expect((await t.view(second)).current).toMatchObject({
      reason: "budget_exceeded",
      budget: { scope: { kind: "group", id: "platform" }, window: "monthly" },
    });
    expect(await reserved(t, second)).toEqual([]);
    // The admin owns both, and passes both; the reservation records both, not only the one the
    // block named (the workflow's, passed again because the maintainer's retry recorded nothing).
    expect(await act(second, action, OLIVIA, PROOF.olivia)).toBe("ok");
    expect((await reserved(t, second))[0]?.override).toEqual({
      scope: { kind: "group", id: "platform" },
      window: "monthly",
      reason: "The release needs this fix today.",
      passed: [{ scope: { kind: "workflow", name: "dev.issue-to-pr" }, window: "daily" }],
    });
  });

  it("needs an admin for a group or team window, and the factory's owner in solo mode", async () => {
    const { act, submit } = await team({ groupBudgets: { daily: { maxCostUsd: 3 } } });
    await submit("1");
    const second = await submit("2");
    const action: RunActionRequest = {
      kind: "retry",
      overBudget: { reason: "The release needs this fix today." },
    };
    expect(await act(second, action, MAX, PROOF.max)).toBe("not_eligible");
    expect(await act(second, action, OLIVIA, PROOF.olivia)).toBe("ok");

    const s = await solo({ daily: { max_cost_usd: 3 } });
    await s.submit({ dedupeKey: "acme/app#1" });
    const blocked = await s.submit({ dedupeKey: "acme/app#2" });
    expect((await s.act(blocked, action, requester)).ok).toBe(false);
    expect((await s.act(blocked, action, owner)).ok).toBe(true);
    expect(await reserved(s, blocked)).toHaveLength(1);
  });

  it("is refused for a run that wasn't refused at admission", async () => {
    const s = await solo({ daily: { max_cost_usd: 30 } });
    const runId = await s.submit();
    const r = await s.act(
      runId,
      { kind: "retry", overBudget: { reason: "The release needs this fix today." } },
      owner,
    );
    expect(r.ok).toBe(false);
  });
});
