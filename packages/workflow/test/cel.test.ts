import type { WorkItem } from "@agentrail/contracts";
import { describe, expect, it } from "vitest";
import {
  classify,
  evalCondition,
  maxTier,
  renderTemplate,
  renderValue,
  scopeOf,
} from "../src/index.ts";

const work: WorkItem = {
  id: "w_1",
  title: "t",
  source: { type: "github.issue" },
  requester: { kind: "user", id: "a" },
  domain: "software",
  labels: ["factory"],
  createdAt: "2026-01-01T00:00:00.000Z",
};
const risk = {
  classify: [
    {
      when: "has(work.labels) && work.labels.exists(l, l == 'factory:high-risk')",
      tier: "high" as const,
    },
    { when: "change.lines_changed > 400", tier: "medium" as const },
    { when: "triage.class == 'deps'", tier: "medium" as const },
  ],
  default: "low" as const,
};
const triageSchema = {
  type: "object" as const,
  properties: { class: { type: "string" as const }, profile: { type: "string" as const } },
};

describe("risk classification", () => {
  it("takes the highest matching rule, the default otherwise", () => {
    const scope = (extra: Partial<Parameters<typeof scopeOf>[0]> = {}) =>
      scopeOf({
        workItem: work,
        artifacts: { triage: { schema: triageSchema, content: { class: "bugfix" } } },
        ...extra,
      });
    expect(classify(risk, scope())).toMatchObject({ tier: "low", rule: "default" });
    expect(
      classify(risk, scope({ change: { paths: [], linesChanged: 500, filesChanged: 1 } })),
    ).toMatchObject({ tier: "medium", rule: 1 });
    expect(
      classify(risk, scope({ workItem: { ...work, labels: ["factory:high-risk"] } })),
    ).toMatchObject({ tier: "high", rule: 0 });
  });

  it("only raises: the triage agent's tier and the earlier tier are floors", () => {
    const scope = scopeOf({ workItem: work });
    const plain = { classify: risk.classify.slice(0, 2), default: "low" as const };
    expect(classify(plain, scope, "medium")).toMatchObject({ tier: "medium", rule: "default" });
    expect(
      classify(plain, scopeOf({ workItem: { ...work, labels: ["factory:high-risk"] } }), "medium"),
    ).toMatchObject({ tier: "high", rule: 0 });
    expect(maxTier("high", "low")).toBe("high");
  });

  it("fails closed: a rule that can't be evaluated counts as matching", () => {
    const c = classify(
      risk,
      scopeOf({ workItem: work, artifacts: { triage: { schema: triageSchema } } }),
    );
    expect(c.tier).toBe("medium");
    expect(c.errors.map((e) => e.rule)).toEqual([2]);
  });
});

describe("conditions and templates", () => {
  const scope = scopeOf({
    workItem: work,
    risk: "high",
    params: { budget: 5 },
    artifacts: {
      triage: { schema: triageSchema, content: { class: "docs", profile: "docs-small" } },
    },
  });
  it("evaluates when conditions over the run", () => {
    expect(evalCondition("risk.tier != 'low'", scope)).toEqual({ ok: true, value: true });
    expect(evalCondition("params.budget > 4.0", scope)).toEqual({ ok: true, value: true });
    expect(evalCondition("risk.tier ==", scope).ok).toBe(false);
  });
  it("renders templates: one expression keeps its value, text around it makes a string", () => {
    expect(renderTemplate("{{ risk.tier == 'high' ? 'review_high' : 'review' }}", scope)).toEqual({
      ok: true,
      value: "review_high",
    });
    expect(renderTemplate("{{ triage.profile }}", scope)).toEqual({
      ok: true,
      value: "docs-small",
    });
    expect(renderTemplate("Fixes {{ work.id }} ({{ triage.class }})", scope)).toEqual({
      ok: true,
      value: "Fixes w_1 (docs)",
    });
    expect(renderTemplate("{{ work.title }} - {{ triage.class }}", scope)).toEqual({
      ok: true,
      value: "t - docs",
    });
    expect(
      renderValue({ draft: true, title: "{{ work.title }}", list: ["{{ risk.tier }}"] }, scope),
    ).toEqual({
      ok: true,
      value: { draft: true, title: "t", list: ["high"] },
    });
  });
});
