import type {
  AccessAction,
  BudgetBlock,
  DirectoryAuthentication,
  Group,
  Limits,
  Principal,
} from "@agentrail/contracts";
import { budgetBookOf, dayWindow, monthWindow } from "../budget-book.ts";
import type { CompiledWorkflow } from "../compile.ts";
import type { BudgetAdmission, BudgetPolicy, BudgetScope, BudgetStatus } from "../contract.ts";
import type { RunView } from "../state.ts";
import { ownerOf } from "./access.ts";
import { type DecisionContext, emit, iso, MIN_REASON, refuse, samePrincipal } from "./context.ts";
import { startRun } from "./spawn.ts";
import { finiteUsd, setTimer, status } from "./status.ts";

/** The run's budgets: the workflow's defaults over the factory's, as the run pinned them. */
export function limitsOf(config: CompiledWorkflow): Limits {
  return {
    ...(config.factoryDefaults.limits ?? {}),
    ...(config.definition.spec.defaults?.limits ?? {}),
  };
}

/** What `run.created` recorded, else (a log from before Wave 8) the pinned configuration's. */
export function runLimits(m: DecisionContext): Limits {
  return m.s?.limits ?? limitsOf(m.config);
}

/**
 * The run's spend against its budgets. Cost counts every attempt. Time is the agents' active time
 * (`Usage.activeMs`, never the hours a run waits for a person), counted from the last fresh time
 * allowance a person granted with `retry` (`run.status_changed` reason `time_budget_renewed`).
 */
export function runBudget(
  view: RunView,
  limits: Limits,
  budget: BudgetPolicy,
  now: number,
): BudgetStatus {
  const createdAt = Date.parse(view.createdAt);
  const allowance = view.timeAllowance;
  if (!allowance) return budget.status(limits, view.usage, createdAt, now);
  const { max_minutes, max_hours, ...rest } = limits;
  const cost = budget.status(rest, view.usage, createdAt, now);
  const time = budget.status(
    {
      ...(max_minutes === undefined ? {} : { max_minutes }),
      ...(max_hours === undefined ? {} : { max_hours }),
    },
    view.usage.slice(allowance.from),
    Date.parse(allowance.at),
    now,
  );
  const exceeded = cost.exceeded ?? time.exceeded;
  return {
    spentUsd: cost.spentUsd,
    ...(cost.limitUsd === undefined ? {} : { limitUsd: cost.limitUsd }),
    elapsedMs: time.elapsedMs,
    ...(time.limitMs === undefined ? {} : { limitMs: time.limitMs }),
    ...(exceeded ? { exceeded } : {}),
  };
}

export const budgetOf = (m: DecisionContext) => runBudget(m.s, runLimits(m), m.deps.budget, m.now);

/** Runs are admitted under their spend windows when the budget policy can admit (P2-08). */
export const admits = (m: DecisionContext) => m.deps.budget.admit !== undefined;

type Hold = { usd: number; basis: "estimate" | "run_limit" | "none" };

/**
 * What a run reserves: its estimate, capped by its own cost limit; with no estimate, its limit;
 * with neither, nothing (`basis: none`), though its spend still counts.
 */
export function holdFor(m: DecisionContext, estimateUsd: number | undefined): Hold {
  const limit = runLimits(m).max_cost_usd;
  const cap = typeof limit === "number" && Number.isFinite(limit) && limit >= 0 ? limit : undefined;
  if (estimateUsd !== undefined && Number.isFinite(estimateUsd) && estimateUsd >= 0)
    return { usd: cap === undefined ? estimateUsd : Math.min(estimateUsd, cap), basis: "estimate" };
  if (cap !== undefined) return { usd: cap, basis: "run_limit" };
  return { usd: 0, basis: "none" };
}

/**
 * The hold a run refused at admission is admitted again with: the estimate it recorded
 * (`blocked.budget.expectedUsd`), on the basis it was refused with (P2-R1 L4). The block has no
 * field for the basis, so the refusal's own timer names it (`<run>:admit:<n>:<basis>`, the
 * timer that admits the run again at its window's end, set in the same transaction). A block
 * recorded before that is read back as it was: the run's own limit, nothing, or an estimate.
 */
function heldBefore(m: DecisionContext, budget: BudgetBlock): Hold {
  const amount = budget.expectedUsd;
  const recorded = refusedBasis(m);
  if (recorded !== undefined) return { usd: amount, basis: recorded };
  if (amount === 0) return { usd: amount, basis: "none" };
  return runLimits(m).max_cost_usd === amount
    ? { usd: amount, basis: "run_limit" }
    : { usd: amount, basis: "estimate" };
}

/** The basis the run's latest refused admission named on its timer, if it named one. */
function refusedBasis(m: DecisionContext): Hold["basis"] | undefined {
  let latest: { n: number; basis?: Hold["basis"] } | undefined;
  for (const id of Object.keys(m.s.timers)) {
    const t = ADMIT_TIMER.exec(id);
    if (!t) continue;
    const n = Number(t[1]);
    if (latest === undefined || n > latest.n)
      latest = { n, ...(t[2] === undefined ? {} : { basis: t[2] as Hold["basis"] }) };
  }
  return latest?.basis;
}

/** `run.created.groups`: the groups owning the repository, unique; absent when none (solo). */
export function groupsField(m: DecisionContext): { groups?: string[] } {
  const ids = [...new Set(owningGroups(m).map((g) => g.id))];
  return ids.length === 0 ? {} : { groups: ids };
}

/** The groups owning the run's repository, from the directory this transaction read. */
function owningGroups(m: DecisionContext): Group[] {
  const repo = m.s.workItem.repo;
  return repo !== undefined && m.directory ? m.directory.owners(repo) : [];
}

const dollars = (n: number) => `$${n.toFixed(2)}`;

/** Who may start a run over a window: its scope's owner (ADR-0019 §6). */
function windowOwner(scope: BudgetScope): { action: AccessAction; who: string } {
  return scope.kind === "group" || scope.kind === "team"
    ? { action: "team_policy.manage", who: "an admin" }
    : { action: "runs.act_any", who: "a maintainer" };
}

function windowName(m: DecisionContext, scope: BudgetScope, window: "daily" | "monthly"): string {
  const repo = m.s.workItem.repo ?? "this repository";
  switch (scope.kind) {
    case "workflow":
      return `The workflow ${scope.name}'s ${window} budget in ${repo}`;
    case "group":
      return `The group ${scope.id}'s ${window} budget`;
    case "factory":
      return `${repo}'s ${window} budget`;
    case "team":
      return `The team's ${window} budget`;
  }
}

function whatToChange(scope: BudgetScope): string {
  switch (scope.kind) {
    case "workflow":
    case "factory":
      return "A maintainer can raise it in factory.yaml, or start the run over budget.";
    case "group":
      return "An admin can raise the group's budget, or start the run over budget.";
    case "team":
      return "An admin can raise it in the team policy, or start the run over budget.";
  }
}

/** The sentence a refused admission shows: what is spent and held, and what to change. */
function budgetSentence(m: DecisionContext, b: BudgetBlock, hold: Hold): string {
  const ask =
    hold.basis === "run_limit"
      ? `this run's cost limit of ${dollars(b.expectedUsd)}`
      : hold.basis === "none" || b.expectedUsd === 0
        ? "this run"
        : `this run's estimate of ${dollars(b.expectedUsd)}`;
  const held = b.reservedUsd > 0 ? ` and open runs hold ${dollars(b.reservedUsd)}` : "";
  return `${windowName(m, b.scope, b.window)} is ${dollars(b.limitUsd)}: ${dollars(b.spentUsd)} is spent${held}, so ${ask} doesn't fit. ${whatToChange(b.scope)} It is admitted again on its own when the window ends (${b.endsAt}).`.slice(
    0,
    500,
  );
}

type Window = { scope: BudgetScope; window: "daily" | "monthly" };

/** An over-budget retry: the window its block named, its reason, and any further window it passed. */
type Override = Window & { reason: string; passed?: Window[] };

const sameWindow = (a: Window, b: Window) =>
  a.window === b.window &&
  a.scope.kind === b.scope.kind &&
  (a.scope.kind === "workflow"
    ? a.scope.name === (b.scope as { name: string }).name
    : a.scope.kind === "group"
      ? a.scope.id === (b.scope as { id: string }).id
      : true);

/** Admission over the book this transaction read: `admit`'s answer, recording nothing. */
function admission(m: DecisionContext, hold: Hold, overridden: readonly Window[]): BudgetAdmission {
  const admit = m.deps.budget.admit;
  if (!admit) return { ok: true, reservation: { usd: hold.usd, scopes: [] } };
  const book = m.book ?? budgetBookOf(undefined);
  const repo = m.s.workItem.repo;
  return admit({
    workflow: m.s.template.name,
    ...(repo === undefined ? {} : { repo }),
    ...(m.config.budgets === undefined ? {} : { factory: m.config.budgets }),
    groups: owningGroups(m),
    ...(m.config.policy?.budgets === undefined ? {} : { team: m.config.policy.budgets }),
    ...(overridden.length === 0 ? {} : { overridden: overridden.map((o) => ({ ...o })) }),
    spend: book.spend(monthWindow(m.now)),
    reservations: book.reservations().filter((r) => r.runId !== m.s.runId),
    expectedUsd: hold.usd,
    now: m.now,
  });
}

/**
 * Records an admitted run's reservation (`budget.reserved`), by the command's actor. In team mode
 * it names every group owning the repository at this admission (`groups`, P2-R1b 4), with a limit
 * or not: the membership the book counts its hold and spend under, as `admission` checked it. The
 * scopes name only those with a limit, so a group that gains one later in the window would miss
 * the run.
 */
function reserve(
  m: DecisionContext,
  hold: Hold,
  admitted: Extract<BudgetAdmission, { ok: true }>,
  override?: Override,
) {
  emit(m, "budget.reserved", {
    runId: m.s.runId,
    usd: finiteUsd(hold.usd),
    basis: hold.basis,
    scopes: admitted.reservation.scopes,
    ...(m.directory ? { groups: [...new Set(owningGroups(m).map((g) => g.id))] } : {}),
    ...(override ? { override } : {}),
  });
}

/**
 * Blocks a refused run `budget_exceeded`, naming the window: owned by the window's owner, and
 * admitted again on its own by a timer at the window's end.
 */
function refuseAdmission(
  m: DecisionContext,
  hold: Hold,
  refused: Extract<BudgetAdmission, { ok: false }>,
) {
  const window = refused.window === "daily" ? dayWindow(m.now) : monthWindow(m.now);
  const budget: BudgetBlock = {
    scope: refused.scope,
    window: refused.window,
    limitUsd: finiteUsd(refused.limitUsd),
    spentUsd: finiteUsd(refused.spentUsd),
    reservedUsd: finiteUsd(refused.reservedUsd),
    expectedUsd: finiteUsd(hold.usd),
    endsAt: iso(window.end),
  };
  status(m, "blocked", {
    reason: "budget_exceeded",
    detail: budgetSentence(m, budget, hold),
    blocked: { budget },
    waiting: { owner: ownerOf(m), deadline: iso(window.end) },
  });
  setTimer(m, `${m.s.runId}:admit:${m.s.timerSeq + 1}:${hold.basis}`, "wait", window.end);
}

/**
 * Admits the run in this transaction (`budget.reserved`), or blocks it `budget_exceeded` naming
 * the first window it doesn't fit, until the window ends. Returns whether it was admitted.
 */
export function admitRun(m: DecisionContext, hold: Hold): boolean {
  const result = admission(m, hold, []);
  if (result.ok) reserve(m, hold, result);
  else refuseAdmission(m, hold, result);
  return result.ok;
}

/** Whether a timer is the end of a refused admission's window. */
const ADMIT_TIMER = /:admit:(\d+)(?::(estimate|run_limit|none))?$/;

export const isAdmitTimer = (timerId: string) => ADMIT_TIMER.test(timerId);

/** The run's admission block, if it is blocked at admission now. */
export function admissionBlock(m: DecisionContext): BudgetBlock | undefined {
  const cur = m.s.current;
  return cur.kind === "blocked" && cur.reason === "budget_exceeded" ? cur.budget : undefined;
}

/** Admits a run refused at admission again, by the same rule, then starts its first stage. */
export function readmit(m: DecisionContext, budget: BudgetBlock) {
  if (admitRun(m, heldBefore(m, budget))) startRun(m);
}

/** Whether `actor` owns a window: may start a run over it (ADR-0019 §6). */
function ownsWindow(
  m: DecisionContext,
  actor: Principal,
  proof: DirectoryAuthentication | undefined,
  scope: BudgetScope,
): boolean {
  if (!m.directory) return samePrincipal(actor, ownerOf(m));
  const can = m.directory.canActAs;
  return proof !== undefined && can?.(proof, actor, windowOwner(scope).action) === true;
}

/** The longest reason `budget.reserved` records (events.schema.json). */
const MAX_REASON = 2000;

/**
 * An over-budget retry (ADR-0019 §6): by the refusing window's owner only, with a reason of at
 * least 10 characters. It admits the run past the window the block names; the run still
 * reserves its estimate against it. A further window that would refuse it still does, unless
 * the same person owns it too: the retry passes each window its actor owns, in admission's
 * order, and stops at the first one they don't, which blocks the run for that window's owner
 * (an admin owns every window). Each window is passed only by someone who owns it, and a run
 * over two windows of one owner needs one retry, not two that undo each other (the block
 * records no earlier override). `budget.reserved` records the window the block named, and in `override.passed` each further one.
 */
export function overBudget(
  m: DecisionContext,
  actor: Principal,
  proof: DirectoryAuthentication | undefined,
  reason: string,
) {
  const budget = admissionBlock(m);
  if (!budget)
    refuse("not_applicable", "Only a run refused at admission can be started over budget.");
  const b = budget as BudgetBlock;
  if (reason.trim().length < MIN_REASON)
    refuse(
      "reason_required",
      "Starting a run over budget needs a reason of at least 10 characters.",
    );
  if (reason.trim().length > MAX_REASON)
    refuse("invalid_decision", `A reason is at most ${MAX_REASON} characters.`);
  if (!ownsWindow(m, actor, proof, b.scope))
    refuse(
      "not_eligible",
      m.directory
        ? `Only ${windowOwner(b.scope).who} can start a run over ${windowName(m, b.scope, b.window).replace(/^The /, "the ")}.`
        : "Only the factory's owner can start a run over budget.",
    );
  const hold = heldBefore(m, b);
  const named: Override = { scope: b.scope, window: b.window, reason: reason.trim() };
  const passed: Window[] = [{ scope: b.scope, window: b.window }];
  for (;;) {
    const result = admission(m, hold, passed);
    if (result.ok) {
      // Every window the retry passed is recorded, not only the one the block named.
      const further = passed.slice(1).map((w) => ({ scope: w.scope, window: w.window }));
      reserve(m, hold, result, further.length === 0 ? named : { ...named, passed: further });
      startRun(m);
      return;
    }
    const next = { scope: result.scope, window: result.window };
    if (passed.some((w) => sameWindow(w, next)) || !ownsWindow(m, actor, proof, next.scope)) {
      refuseAdmission(m, hold, result);
      return;
    }
    passed.push(next);
  }
}
