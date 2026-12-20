import { createGitHubClient } from "@agentrail/github";
import { createFakeGitHub } from "@agentrail/github/testing";
import type { EffectRequest } from "@agentrail/workflow";
import { describe, expect, it } from "vitest";
import { createEffectors } from "../src/index.ts";

const slug = "example/widget";
const runId = "r_sample";
const headSha = "a".repeat(40);
const baseSha = "b".repeat(40);
const mergeSha = "c".repeat(40);
const ref = "factory/r_sample/implement";
const path = `/repos/${slug}`;
const botLogin = "factory[bot]";
const prUrl = `https://github.example/${slug}/pull/8`;
const pr = { number: 8, url: prUrl, headSha };
const git = { repo: slug, ref: `refs/heads/${ref}`, baseRef: "main", baseSha, headSha };
const change = { name: "change", type: "git/change", hash: `sha256:${"d".repeat(64)}`, git };
const approval = { approvalId: "ap_test", bindsTo: [{ name: change.name, hash: change.hash }] };
const marker = (effect: string) => `<!-- factory:effect ${runId}:apply:1:${effect} -->`;
const issue: EffectRequest["workItem"] = {
  id: "wi_sample",
  title: "Fix the widget",
  source: { type: "github.issue_labeled", externalId: "#5" },
  requester: { kind: "user", id: "requester" },
  domain: "software",
  repo: slug,
  createdAt: "2026-11-25T12:00:00Z",
};
const restPR = {
  number: pr.number,
  html_url: pr.url,
  head: { sha: headSha, ref, label: `example:${ref}`, repo: { full_name: slug } },
  body: null,
  state: "open",
  base: { ref: "main" },
};
const graphPR = { id: "PR_test", number: pr.number, url: pr.url, headRefOid: headSha };
const mergePR = {
  ...graphPR,
  merged: false,
  baseRefName: "main",
  baseRefOid: baseSha,
  isDraft: false,
  mergeCommit: null,
  mergeQueue: null,
  mergeQueueEntry: null,
  autoMergeRequest: null,
};
const pullList = `${path}/pulls?state=all&head=example%3Afactory%2Fr_sample%2Fimplement&per_page=100`;
const comments = `${path}/issues/5/comments`;
const merged = { ok: true, result: { ...pr, status: "merged", mergeSha }, externalUrl: prUrl };

type Exchange = {
  path: string;
  method?: string;
  request?: unknown;
  operation?: string;
  response: unknown;
  status?: number;
  headers?: Record<string, string>;
};

function recorded(exchanges: Exchange[], fake?: Awaited<ReturnType<typeof createFakeGitHub>>) {
  const baseUrl = fake?.baseUrl ?? "https://recording.example";
  let cursor = 0;
  const problems: string[] = [];
  const client = createGitHubClient({
    baseUrl,
    tokenProvider: { getToken: async () => ({ ok: true, value: "test-token-effector" }) },
    maxRetries: 0,
    fetch: async (url, init) => {
      const expected = exchanges[cursor];
      const actual = url.pathname + url.search;
      const method = init.method ?? "GET";
      try {
        if (fake && (actual !== expected?.path || method !== (expected?.method ?? "GET")))
          return await fetch(url, init);
        expect(actual).toBe(expected?.path);
        if (!expected) throw Error("Unexpected request");
        cursor++;
        expect(method).toBe(expected.method ?? "GET");
        expect(new Headers(init.headers).has("Authorization")).toBe(true);
        if (expected.request !== undefined || expected.operation) {
          const body: unknown = JSON.parse(String(init.body));
          if (expected.operation) {
            expect(body).toMatchObject({
              query: expect.stringContaining(expected.operation),
              ...(expected.request === undefined ? {} : { variables: expected.request }),
            });
          } else expect(body).toEqual(expected.request);
        }
        return Response.json(expected.response, {
          status: expected.status ?? 200,
          ...(expected.headers && { headers: expected.headers }),
        });
      } catch (error) {
        problems.push(String(error));
        throw error;
      }
    },
  });
  const registry = createEffectors({
    client,
    owner: "example",
    botLogin,
    runBaseUrl: "https://factory.example",
  });
  function apply(effect: string, fields: Partial<EffectRequest> = {}) {
    const effector = registry.find((candidate) => candidate.name === effect);
    if (!effector) throw Error("Missing effector");
    return effector.apply(
      {
        runId,
        stage: { id: "apply", attempt: 1 },
        effect,
        idempotencyKey: `${runId}:apply:1:${effect}`,
        change,
        workItem: issue,
        params: {},
        ...fields,
      },
      new AbortController().signal,
    );
  }
  function done() {
    expect(problems).toEqual([]);
    expect(cursor).toBe(exchanges.length);
  }
  return { apply, done, registry };
}

function graph(operation: string, data: unknown, variables?: unknown): Exchange {
  return { path: "/graphql", method: "POST", operation, request: variables, response: { data } };
}

const mergeEffect = "github.merge_pull_request";
const approveMerge = { approval, params: { number: 8, method: "rebase" } };
const autoMergeRequest = { mergeMethod: "REBASE" };
const pendingCheck = 'Required status check "CI passed" is expected.';
const blockedPR = {
  ...mergePR,
  mergeStateStatus: "BLOCKED",
  reviewDecision: "APPROVED",
  state: "OPEN",
  autoMergeRequest: null,
  statusCheckRollup: null,
  potentialMergeCommit: null,
};

function refusedMerge(message: string): Exchange {
  return {
    path: `${path}/pulls/8/merge`,
    method: "PUT",
    request: { sha: headSha, merge_method: "rebase" },
    response: { message },
    status: 405,
  };
}

function checkPage(nodes: unknown[], endCursor: string | null = null) {
  return { contexts: { nodes, pageInfo: { hasNextPage: endCursor !== null, endCursor } } };
}

function getPR(data: unknown) {
  return graph(
    "repository(",
    { repository: { pullRequest: data } },
    {
      owner: "example",
      name: "widget",
      number: 8,
    },
  );
}

describe("GitHub effectors", () => {
  it("advertises the workflow contract names and approval flags", () => {
    expect(
      recorded([]).registry.map(({ name, requiresApproval }) => [name, requiresApproval]),
    ).toEqual([
      ["github.open_pull_request", false],
      ["github.comment", false],
      ["github.mark_ready", false],
      ["github.merge_pull_request", true],
      ["github.revert", false],
    ]);
  });

  it("declares what a repeated delivery may do, and only idempotent effectors need approval", () => {
    const registry = recorded([]).registry;
    expect(registry.map(({ name, guarantee }) => [name, guarantee])).toEqual([
      ["github.open_pull_request", "lookup"],
      ["github.comment", "lookup"],
      ["github.mark_ready", "idempotent"],
      ["github.merge_pull_request", "idempotent"],
      ["github.revert", "lookup"],
    ]);
    for (const effector of registry)
      if (effector.requiresApproval) expect(effector.guarantee).toBe("idempotent");
  });

  // Recovery reads pull requests in any state (ADR-0018): a closed one satisfies it only when it
  // carries this effect's marker.
  it("opens a draft with run, issue, readiness and marker, then recovers an open PR on retry", async () => {
    const effect = "github.open_pull_request";
    const fake = recorded([
      { path: pullList, response: [] },
      {
        path: `${path}/pulls`,
        method: "POST",
        request: {
          title: issue.title,
          body: `Ready for review\n\n[Factory run](<https://factory.example/runs/${runId}>)\n\nCloses #5\n\n${marker(effect)}`,
          head: ref,
          base: "main",
          draft: true,
        },
        response: { ...restPR, draft: true },
      },
      {
        path: pullList,
        response: [{ ...restPR, head: { ...restPR.head, repo: null } }],
      },
    ]);
    const fields = { params: { readinessHeadline: "Ready for review" } };
    const expected = { ok: true, result: pr, externalUrl: prUrl };
    expect(await fake.apply(effect, fields)).toEqual(expected);
    expect(await fake.apply(effect, fields)).toEqual(expected);
    fake.done();
  });

  it("truncates a long title without splitting a Unicode character", async () => {
    const title = `${"a".repeat(255)}😀`;
    const fake = recorded([
      { path: pullList, response: [] },
      {
        path: `${path}/pulls`,
        method: "POST",
        request: {
          title,
          body: `[Factory run](<https://factory.example/runs/${runId}>)

Closes #5

${marker("github.open_pull_request")}`,
          head: ref,
          base: "main",
          draft: true,
        },
        response: restPR,
      },
    ]);
    expect(
      await fake.apply("github.open_pull_request", {
        workItem: { ...issue, title: `${title} tail` },
      }),
    ).toMatchObject({ ok: true });
    fake.done();
  });

  it("cannot recover a comment from another comment's trailing marker", async () => {
    const effect = "github.comment";
    const ownMarker = marker(effect);
    const otherMarker = ownMarker.replace(":apply:", ":other:");
    const endpoint = comments;
    const list = `${endpoint}?per_page=100`;
    const url = `https://github.example/${slug}/issues/5#issuecomment-18`;
    const fake = recorded([
      {
        path: list,
        response: [
          {
            id: 17,
            body: `${otherMarker}

${ownMarker}`,
            html_url: url,
            user: { login: botLogin },
          },
        ],
      },
      {
        path: endpoint,
        method: "POST",
        request: {
          body: `${ownMarker}

&lt;!-- factory:effect unrelated -->`,
        },
        response: { id: 18, html_url: url },
      },
    ]);
    expect(
      await fake.apply(effect, { params: { body: "<!-- factory:effect unrelated -->" } }),
    ).toMatchObject({ ok: true, result: { id: 18 } });
    fake.done();
  });

  it("adds an issue comment once and recovers it on a later page", async () => {
    const effect = "github.comment";
    const list = `${comments}?per_page=100`;
    const body = `${marker(effect)}\n\nThe gates passed.`;
    const url = `https://github.example/${slug}/issues/5#issuecomment-17`;
    const result = { id: 17, body, html_url: url, user: { login: botLogin } };
    const fake = recorded([
      { path: list, response: [] },
      { path: comments, method: "POST", request: { body }, response: result },
      {
        path: list,
        response: [{ ...result, id: 16, user: { login: "someone-else" } }],
        headers: { link: `<https://recording.example${list}&page=2>; rel="next"` },
      },
      { path: `${list}&page=2`, response: [result] },
    ]);
    const expected = { ok: true, result: { id: 17, number: 5, url }, externalUrl: url };
    expect(await fake.apply(effect, { params: { body: "The gates passed." } })).toEqual(expected);
    expect(await fake.apply(effect, { params: { body: "The gates passed." } })).toEqual(expected);
    fake.done();
  });

  it("creates one marked status and edits only the bot's copy, even on late redelivery", async () => {
    const effect = "github.comment";
    const list = `${comments}?per_page=100`;
    const url = `https://github.example/${slug}/issues/5#issuecomment-17`;
    const fields = (revision: number, body: string) => ({
      idempotencyKey: `${runId}:issue-status:${revision}:github.comment`,
      params: { mode: "update_in_place", revision, body },
    });
    const body = (revision: number, text: string) =>
      `<!-- factory:status ${runId} -->\n\n<!-- factory:revision ${revision} -->\n\n${text}`;
    const first = { id: 17, body: body(1, "Triaged."), html_url: url, user: { login: botLogin } };
    const second = { ...first, body: body(2, "Merged.") };
    const fake = recorded([
      { path: list, response: [{ ...first, id: 16, user: { login: "other" } }] },
      { path: comments, method: "POST", request: { body: first.body }, response: first },
      { path: list, response: [first] },
      {
        path: `${path}/issues/comments/17`,
        method: "PATCH",
        request: { body: second.body },
        response: second,
      },
      { path: list, response: [second] },
    ]);
    await Promise.all([
      fake.apply(effect, fields(1, "Triaged.")),
      fake.apply(effect, fields(2, "Merged.")),
    ]);
    expect(await fake.apply(effect, fields(1, "Triaged."))).toMatchObject({
      ok: true,
      result: { id: 17 },
    });
    fake.done();
  });

  it("comments on the pull request whose comment started the run", async () => {
    const effect = "github.comment";
    const endpoint = `${path}/issues/8/comments`;
    const body = `${marker(effect)}\n\nTriaged.`;
    const url = `${prUrl}#issuecomment-18`;
    const fake = recorded([
      { path: `${endpoint}?per_page=100`, response: [] },
      {
        path: endpoint,
        method: "POST",
        request: { body },
        response: { id: 18, body, html_url: url, user: { login: botLogin } },
      },
    ]);
    const source = { type: "github.issue_comment", externalId: `${slug}#8`, url: prUrl };
    expect(
      await fake.apply(effect, {
        workItem: { ...issue, source },
        params: { body: "Triaged." },
      }),
    ).toEqual({ ok: true, result: { id: 18, number: 8, url }, externalUrl: url });
    fake.done();
  });

  it("serializes overlapping deliveries of a pull request comment", async () => {
    const effect = "github.comment";
    const endpoint = `${path}/issues/8/comments`;
    const list = `${endpoint}?per_page=100`;
    const text = "# Passed\n\n```";
    const body = `${marker(effect)}\n\n${text}`;
    const url = `${prUrl}#issuecomment-18`;
    const result = { id: 18, body, html_url: url, user: { login: botLogin } };
    const fake = recorded([
      { path: list, response: [] },
      { path: endpoint, method: "POST", request: { body }, response: result },
      { path: list, response: [result] },
    ]);
    const fields = { params: { number: 8, body: text } };
    const expected = { ok: true, result: { id: 18, number: 8, url }, externalUrl: url };
    expect(await Promise.all([fake.apply(effect, fields), fake.apply(effect, fields)])).toEqual([
      expected,
      expected,
    ]);
    fake.done();
  });

  it("marks a draft ready and recovers the ready state on retry", async () => {
    const effect = "github.mark_ready";
    const ready = { ...graphPR, isDraft: false };
    const fake = recorded([
      getPR({ ...graphPR, isDraft: true }),
      graph(
        "markPullRequestReadyForReview(",
        { markPullRequestReadyForReview: { pullRequest: ready } },
        {
          input: { pullRequestId: graphPR.id, clientMutationId: `${runId}:apply:1:${effect}` },
        },
      ),
      getPR(ready),
    ]);
    const expected = { ok: true, result: pr, externalUrl: prUrl };
    expect(await fake.apply(effect, { params: { number: 8 } })).toEqual(expected);
    expect(await fake.apply(effect, { params: { number: 8 } })).toEqual(expected);
    fake.done();
  });

  it("pins squash merge to the approved head and recovers the merge commit on retry", async () => {
    const fake = recorded([
      { path: pullList, response: [restPR] },
      getPR(mergePR),
      {
        path: `${path}/pulls/8/merge`,
        method: "PUT",
        request: { sha: headSha, merge_method: "squash" },
        response: { merged: true, sha: mergeSha, message: "Pull Request successfully merged" },
      },
      { path: pullList, response: [restPR] },
      getPR({ ...mergePR, merged: true, mergeCommit: { oid: mergeSha } }),
    ]);
    expect(await fake.apply("github.merge_pull_request", { approval })).toEqual(merged);
    expect(await fake.apply("github.merge_pull_request", { approval })).toEqual(merged);
    fake.done();
  });

  it("pins the merge queue entry to the approved head and recovers the current entry", async () => {
    const effect = "github.merge_pull_request";
    const queuePR = { ...mergePR, mergeQueue: { id: "MQ_test" } };
    const entry = { id: "MQE_test", headCommit: { oid: headSha } };
    const fake = recorded([
      getPR(queuePR),
      graph(
        "enqueuePullRequest(",
        { enqueuePullRequest: { mergeQueueEntry: entry } },
        {
          input: {
            pullRequestId: graphPR.id,
            expectedHeadOid: headSha,
            clientMutationId: `${runId}:apply:1:${effect}`,
          },
        },
      ),
      getPR({ ...queuePR, mergeQueueEntry: entry }),
    ]);
    const expected = {
      ok: true,
      result: { ...pr, status: "queued", queueEntryId: entry.id },
      externalUrl: prUrl,
    };
    expect(await fake.apply(effect, { approval, params: { number: 8 } })).toEqual(expected);
    expect(await fake.apply(effect, { approval, params: { number: 8 } })).toEqual(expected);
    fake.done();
  });

  it("waits on several required checks after a plural merge refusal", async () => {
    const fake = recorded([
      getPR(mergePR),
      refusedMerge("Required status checks are still waiting for results."),
      getPR({
        ...blockedPR,
        statusCheckRollup: checkPage([
          { name: "Build", isRequired: true, status: "QUEUED", conclusion: null },
          { context: "Legacy CI", isRequired: true, state: "PENDING" },
          { name: "Tests", isRequired: true, status: "COMPLETED", conclusion: "SUCCESS" },
          { name: "Optional", isRequired: false, status: "COMPLETED", conclusion: "FAILURE" },
        ]),
      }),
    ]);
    const result = await fake.apply(mergeEffect, approveMerge);
    expect(result).toMatchObject({
      ok: false,
      error: { code: "checks_pending", message: expect.stringContaining("Build, Legacy CI") },
      retryable: true,
    });
    fake.done();
  });

  it("waits for several expected checks with no posted statuses", async () => {
    const refusal = 'Required status checks "Build" and "Test" are expected.';
    const fake = recorded([getPR(mergePR), refusedMerge(refusal), getPR(blockedPR)]);
    expect(await fake.apply(mergeEffect, approveMerge)).toMatchObject({
      ok: false,
      error: { code: "checks_pending", message: expect.stringContaining('"Build" and "Test"') },
      retryable: true,
    });
    fake.done();
  });

  for (const message of [
    "At least 1 approving review is required.",
    "Pull Request has merge conflicts.",
    "Pull Request is still a draft.",
    `${pendingCheck} At least 1 approving review is required.`,
  ]) {
    it(`keeps the direct merge refusal when GitHub says ${message}`, async () => {
      const fake = recorded([getPR(mergePR), refusedMerge(message)]);
      expect(await fake.apply(mergeEffect, approveMerge)).toEqual({
        ok: false,
        error: { code: "not_mergeable", message },
        retryable: false,
      });
      fake.done();
    });
  }

  it("fails a required check on the second page of the potential merge commit", async () => {
    const failed = { name: "Tests", isRequired: true, status: "COMPLETED", conclusion: "FAILURE" };
    const fake = recorded([
      getPR(mergePR),
      refusedMerge("Pull Request is not mergeable"),
      getPR({
        ...blockedPR,
        potentialMergeCommit: {
          oid: mergeSha,
          statusCheckRollup: checkPage(
            [{ name: "Build", isRequired: true, status: "IN_PROGRESS", conclusion: null }],
            "more-checks",
          ),
        },
      }),
      graph(
        "contexts(first: 100, after: $after)",
        {
          repository: {
            pullRequest: {
              ...blockedPR,
              potentialMergeCommit: { oid: mergeSha, statusCheckRollup: checkPage([failed]) },
            },
          },
        },
        { owner: "example", name: "widget", number: 8, after: "more-checks" },
      ),
    ]);
    expect(await fake.apply(mergeEffect, approveMerge)).toMatchObject({
      ok: false,
      error: { code: "not_mergeable", message: expect.stringContaining("Tests") },
      retryable: false,
    });
    fake.done();
  });

  for (const blocker of [{ reviewDecision: "REVIEW_REQUIRED" }, { mergeStateStatus: "DIRTY" }]) {
    it(`fails the merge with ${Object.values(blocker)[0]}`, async () => {
      const fake = recorded([
        getPR(mergePR),
        refusedMerge(pendingCheck),
        getPR({ ...blockedPR, ...blocker }),
      ]);
      expect(await fake.apply(mergeEffect, approveMerge)).toMatchObject({
        ok: false,
        error: { code: "not_mergeable" },
        retryable: false,
      });
      fake.done();
    });
  }

  it("keeps an indeterminate check read retryable", async () => {
    const fake = recorded([
      getPR(mergePR),
      refusedMerge("Pull Request is not mergeable"),
      { ...getPR(blockedPR), response: { errors: [{ message: "Could not compute checks" }] } },
    ]);
    expect(await fake.apply(mergeEffect, approveMerge)).toMatchObject({
      ok: false,
      retryable: true,
    });
    fake.done();
  });

  it("disables previously enabled auto-merge before attempting the direct merge", async () => {
    const fake = recorded([
      getPR({ ...mergePR, autoMergeRequest }),
      graph(
        "disablePullRequestAutoMerge(",
        { disablePullRequestAutoMerge: { pullRequest: mergePR } },
        {
          input: {
            pullRequestId: graphPR.id,
            clientMutationId: `${runId}:apply:1:${mergeEffect}`,
          },
        },
      ),
      getPR(mergePR),
      refusedMerge(pendingCheck),
      getPR(blockedPR),
    ]);
    expect(await fake.apply(mergeEffect, approveMerge)).toMatchObject({
      ok: false,
      error: { code: "checks_pending" },
      retryable: true,
    });
    fake.done();
  });

  it("reports a moved head while checking a refused direct merge", async () => {
    const fake = recorded([
      getPR(mergePR),
      refusedMerge(pendingCheck),
      getPR({ ...blockedPR, headRefOid: mergeSha }),
    ]);
    expect(await fake.apply(mergeEffect, approveMerge)).toMatchObject({
      ok: false,
      error: { code: "head_moved" },
      retryable: false,
    });
    fake.done();
  });

  it("refuses to merge onto a different base commit", async () => {
    const fake = recorded([getPR({ ...mergePR, baseRefOid: "0".repeat(40) })]);
    expect(
      await fake.apply("github.merge_pull_request", { approval, params: { number: 8 } }),
    ).toMatchObject({ ok: false, error: { code: "base_moved" }, retryable: false });
    fake.done();
  });

  it("refuses a queued entry for a different head", async () => {
    const fake = recorded([
      getPR({
        ...mergePR,
        mergeQueue: { id: "MQ_test" },
        mergeQueueEntry: { id: "MQE_test", headCommit: { oid: mergeSha } },
      }),
    ]);
    expect(
      await fake.apply("github.merge_pull_request", { approval, params: { number: 8 } }),
    ).toMatchObject({ ok: false, error: { code: "head_moved" }, retryable: false });
    fake.done();
  });

  it("creates a draft revert and recovers its marker after a lost response", async () => {
    const effect = "github.revert";
    const source = { ...graphPR, mergedAt: "2026-11-25T12:00:00Z" };
    const url = `https://github.example/${slug}/pull/12`;
    const revertHead = "e".repeat(40);
    const body = `Reverts #8.\n\n${marker(effect)}`;
    const list = `${path}/pulls?state=all&sort=created&direction=desc&per_page=100&page=1`;
    const fake = recorded([
      getPR(source),
      // Even a full page cannot have a revert once creation time precedes the original merge.
      {
        path: list,
        response: Array.from({ length: 100 }, () => ({ created_at: "2026-11-25T11:00:00Z" })),
      },
      {
        ...graph("revertPullRequest(", null, {
          input: {
            pullRequestId: graphPR.id,
            draft: true,
            body,
            clientMutationId: `${runId}:apply:1:${effect}`,
          },
        }),
        status: 502,
      },
      getPR(source),
      {
        path: list,
        response: [
          {
            number: 12,
            created_at: "2026-11-25T13:00:00Z",
            body,
            html_url: url,
            user: { login: botLogin },
            head: { sha: revertHead },
          },
        ],
      },
    ]);
    expect(await fake.apply(effect, { params: { number: 8 } })).toMatchObject({
      ok: false,
      retryable: true,
    });
    expect(await fake.apply(effect, { params: { number: 8 } })).toEqual({
      ok: true,
      result: { number: 12, url, headSha: revertHead },
      externalUrl: url,
    });
    fake.done();
  });

  it("decodes the draft revert returned by GitHub", async () => {
    const url = `https://github.example/${slug}/pull/12`;
    const fake = recorded([
      getPR({ ...graphPR, mergedAt: "2026-11-25T12:00:00Z" }),
      {
        path: `${path}/pulls?state=all&sort=created&direction=desc&per_page=100&page=1`,
        response: [],
      },
      graph("revertPullRequest(", {
        revertPullRequest: {
          revertPullRequest: { number: 12, url, headRefOid: mergeSha, isDraft: true },
        },
      }),
    ]);
    expect(await fake.apply("github.revert", { params: { number: 8 } })).toEqual({
      ok: true,
      result: { number: 12, url, headSha: mergeSha },
      externalUrl: url,
    });
    fake.done();
  });

  it("refuses merges without approval or with a stale binding before contacting GitHub", async () => {
    const fake = recorded([]);
    const effect = "github.merge_pull_request";
    expect(await fake.apply(effect)).toMatchObject({
      ok: false,
      error: { code: "approval_required" },
      retryable: false,
    });
    expect(
      await fake.apply(effect, {
        approval: {
          ...approval,
          bindsTo: [{ name: change.name, hash: `sha256:${"0".repeat(64)}` }],
        },
      }),
    ).toMatchObject({ ok: false, error: { code: "stale_approval" }, retryable: false });
    fake.done();
  });

  it("refuses a moved head even if GitHub reports the PR as merged", async () => {
    const fake = recorded([getPR({ ...mergePR, merged: true, headRefOid: mergeSha })]);
    expect(
      await fake.apply("github.merge_pull_request", { approval, params: { number: 8 } }),
    ).toMatchObject({
      ok: false,
      error: { code: "head_moved" },
      retryable: false,
    });
    fake.done();
  });

  for (const [status, code, retryable] of [
    [405, "checks_pending", true],
    [409, "head_moved", false],
    [429, "rate_limited", true],
    [503, "github_unavailable", true],
  ] as const) {
    it(`maps REST merge HTTP ${status} using the GitHub testing fake`, async () => {
      const server = await createFakeGitHub();
      try {
        server.inject({
          path: `${path}/pulls/8/merge`,
          method: "PUT",
          status,
          message: "Branch protection requires checks",
        });
        const fake = recorded(
          [getPR(mergePR), ...(status === 405 ? [getPR(blockedPR)] : [])],
          server,
        );
        const result = await fake.apply("github.merge_pull_request", {
          approval,
          params: { number: 8, method: "rebase" },
        });
        expect(result).toMatchObject({ ok: false, error: { code }, retryable });
        if (status === 405)
          expect(result).toMatchObject({ error: { message: "Branch protection requires checks" } });
        expect(server.requests.map(({ method, body }) => ({ method, body }))).toEqual([
          { method: "PUT", body: { sha: headSha, merge_method: "rebase" } },
        ]);
        fake.done();
      } finally {
        await server.close();
      }
    });
  }

  for (const [type, code, retryable] of [
    ["RATE_LIMITED", "rate_limited", true],
    ["FORBIDDEN", "github_graphql", false],
  ] as const) {
    it(`maps GraphQL ${type} errors and redacts tokens`, async () => {
      const fake = recorded([
        getPR({ ...graphPR, isDraft: true }),
        {
          path: "/graphql",
          method: "POST",
          operation: "markPullRequestReadyForReview(",
          response: {
            data: { markPullRequestReadyForReview: null },
            errors: [{ type, message: "Rejected test-token-effector" }],
          },
        },
      ]);
      expect(await fake.apply("github.mark_ready", { params: { number: 8 } })).toEqual({
        ok: false,
        error: { code, message: "Rejected [redacted]" },
        retryable,
      });
      fake.done();
    });
  }
});
