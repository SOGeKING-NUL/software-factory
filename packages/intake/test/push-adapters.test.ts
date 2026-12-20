import { createHash, createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  type InboundDelivery,
  linearAdapter,
  pagerDutyAdapter,
  type SourceSecrets,
  sentryAdapter,
  slackAdapter,
} from "../src/index.ts";
import { actor, linear, linearSession, organizationId } from "./fixtures/linear.ts";
import { pagerduty } from "./fixtures/pagerduty.ts";
import { sentry } from "./fixtures/sentry.ts";
import { slack, slackCommand, slackMention } from "./fixtures/slack.ts";

const now = Date.parse("2026-11-25T09:00:00Z");
const sourceId = "checkout";
const secrets: SourceSecrets = { sourceId, secrets: ["test-token-old", "test-token-new"] };
const encoder = new TextEncoder();

const fixtures = [
  [
    sentryAdapter,
    sentry,
    "sentry-hook-signature",
    "sentry.issue_alert",
    "5001",
    "Checkout failed",
    86_400_001,
  ],
  [
    pagerDutyAdapter,
    pagerduty,
    "x-pagerduty-signature",
    "pagerduty.incident_triggered",
    "PTEST01",
    "Checkout latency",
    86_400_001,
  ],
  [
    linearAdapter,
    linear,
    "linear-signature",
    "linear.issue_assigned",
    linear.data.id,
    "Fix checkout",
    60_001,
  ],
  [
    slackAdapter,
    slack,
    "x-slack-signature",
    "slack.command",
    slackCommand.trigger_id,
    slackCommand.text,
    300_001,
  ],
] as const;

const iso = "2026-11-25T08:59:30.000Z";
const hash = (value: Uint8Array | string) =>
  `sha256:${createHash("sha256").update(value).digest("hex")}`;
const goldens = {
  sentry: {
    key: `${sentry.data.event.event_id}:triggered`,
    details: {
      body: "Payment service timed out",
      url: "https://sentry.example/issues/5001/",
      fields: { action: "triggered", project: "42", rule: "Checkout errors" },
      occurredAt: iso,
    },
  },
  pagerduty: {
    key: pagerduty.event.id,
    details: {
      url: "https://pagerduty.example/incidents/PTEST01",
      fields: { eventType: "incident.triggered", service: "PTEST02" },
      occurredAt: iso,
    },
  },
  linear: {
    key: hash(
      JSON.stringify([linear.webhookId, linear.data.id, linear.data.updatedAt, "Issue", "update"]),
    ),
    details: {
      body: "Handle a payment timeout",
      url: "https://linear.app/example/issue/ENG-1",
      occurredAt: iso,
      actor: {
        identity: { kind: "linear", organization: organizationId, user: actor.id },
        externalId: actor.id,
        bot: false,
        displayName: "Alex",
      },
      labels: linear.data.labelIds,
      fields: {
        action: "update",
        team: linear.data.teamId,
        assignee: linear.data.assigneeId,
        labels: linear.data.labelIds,
      },
    },
  },
  slack: {
    key: hash(slack),
    details: {
      actor: { identity: { kind: "slack", team: "TTEST01", user: "UTEST01" } },
      fields: { team: "TTEST01", channel: "CTEST01", command: "/factory" },
    },
  },
};

function signed(
  fixture: (typeof fixtures)[number],
  payload: unknown = fixture[1],
  timestamp = now - 30_000,
  secret = "test-token-new",
): InboundDelivery {
  const [adapter, , header] = fixture;
  const body = encoder.encode(
    typeof payload === "string" ? payload : JSON.stringify(payload, null, 2),
  );
  const headers: Record<string, string> = {};
  const hmac = createHmac("sha256", secret);
  if (adapter.provider === "slack") {
    headers["x-slack-request-timestamp"] = String(timestamp / 1000);
    hmac.update(`v0:${timestamp / 1000}:`);
  }
  const hex = hmac.update(body).digest("hex");
  headers[header] =
    adapter.provider === "slack"
      ? `v0=${hex}`
      : adapter.provider === "pagerduty"
        ? `v2=ignored, v1=${"0".repeat(64)}, v1=${hex}`
        : hex;
  return { transport: "webhook", sourceId, receivedAt: now, headers, body };
}

for (const fixture of fixtures) {
  const [adapter, , header, type, externalId, title, window] = fixture;
  describe(adapter.provider, () => {
    it("authenticates rotated secrets and produces a deterministic, source-scoped observation", () => {
      const delivery = signed(fixture);
      const verified = adapter.verify(delivery, secrets, now);
      if (!verified.ok) throw Error(verified.message);
      const { eventKey } = verified.delivery;
      const golden = goldens[adapter.provider as keyof typeof goldens];
      expect(eventKey).toBe(golden.key);
      const expected = {
        ...golden.details,
        source: { id: sourceId, provider: adapter.provider, auth: "signature" },
        type,
        externalId,
        title,
        deliveryId: `${sourceId}:${eventKey}`,
      };
      expect(adapter.parse(verified.delivery)).toEqual({
        ok: true,
        observations: [expected],
        ...(adapter.provider === "slack" ? { reply: { status: 200 } } : {}),
      });

      const retry = adapter.verify({ ...delivery, receivedAt: now + 1 }, secrets, now + 1);
      if (!retry.ok) throw Error(retry.message);
      expect(adapter.parse(retry.delivery)).toEqual(adapter.parse(verified.delivery));

      const retargeted = { ...delivery, sourceId: "search" };
      expect(adapter.verify(retargeted, secrets, now)).toMatchObject({
        ok: false,
        code: "unsupported",
      });
      expect(
        adapter.verify(retargeted, { sourceId: "search", secrets: ["test-token-search"] }, now),
      ).toMatchObject({ ok: false, code: "bad_signature" });
      const other = adapter.verify(
        signed(fixture, fixture[1], now - 30_000, "test-token-search"),
        { sourceId, secrets: ["test-token-search"] },
        now,
      );
      if (!other.ok) throw Error(other.message);
      expect(other.delivery.eventKey).toBe(eventKey);
    });

    it("refuses tampering, absent or malformed signatures, and stale events", () => {
      const delivery = signed(fixture);
      expect(adapter.verify(delivery, secrets, now - 30_000 + window)).toMatchObject({
        ok: false,
        code: "stale",
      });
      expect(adapter.verify({ ...delivery, headers: {} }, secrets, now)).toMatchObject({
        ok: false,
        code: "missing_signature",
      });
      expect(
        adapter.verify(
          { ...delivery, headers: { ...delivery.headers, [header]: "123" } },
          secrets,
          now,
        ),
      ).toMatchObject({ ok: false, code: "bad_signature" });
      const body = delivery.body.slice();
      body[0] = (body[0] ?? 0) ^ 1;
      expect(adapter.verify({ ...delivery, body }, secrets, now)).toMatchObject({
        ok: false,
        code: "bad_signature",
      });
    });
  });
}

describe("authenticated vendor payloads", () => {
  it("uses the Sentry body for the event type and time", () => {
    const delivery = signed(fixtures[0]);
    expect(
      sentryAdapter.verify(
        { ...delivery, headers: { ...delivery.headers, "sentry-hook-resource": "issue" } },
        secrets,
        now,
      ),
    ).toMatchObject({ ok: false, code: "inconsistent" });
    expect(
      sentryAdapter.verify(
        {
          ...delivery,
          headers: {
            ...delivery.headers,
            "sentry-hook-resource": "event_alert",
            "sentry-hook-timestamp": "1",
          },
        },
        secrets,
        now,
      ),
    ).toMatchObject({ ok: true, delivery: { occurredAt: now - 30_000 } });
  });

  it("uses Linear body identity and ignores unsigned routing and delivery headers", () => {
    const delivery = signed(fixtures[2]);
    const verified = linearAdapter.verify(
      {
        ...delivery,
        headers: {
          ...delivery.headers,
          "linear-event": "Comment",
          "linear-delivery": "bogus",
          "linear-timestamp": "1",
        },
      },
      secrets,
      now,
    );
    if (!verified.ok) throw Error(verified.message);
    expect(linearAdapter.parse(verified.delivery)).toMatchObject({
      ok: true,
      observations: [
        { actor: { identity: { kind: "linear", organization: organizationId, user: actor.id } } },
      ],
    });
    const session = linearAdapter.verify(signed(fixtures[2], linearSession), secrets, now);
    if (!session.ok) throw Error(session.message);
    expect(linearAdapter.parse(session.delivery)).toMatchObject({
      ok: true,
      observations: [
        {
          type: "linear.agent_session_created",
          externalId: linear.data.id,
          actor: { identity: { kind: "linear", organization: organizationId, user: actor.id } },
        },
      ],
    });
  });

  it("authenticates Slack's timestamp and rejects a future signature beyond the window", () => {
    const delivery = signed(fixtures[3]);
    const signature = delivery.headers["x-slack-signature"] ?? "";
    expect(
      slackAdapter.verify(
        { ...delivery, headers: { "x-slack-signature": signature } },
        secrets,
        now,
      ),
    ).toMatchObject({ ok: false, code: "missing_signature" });
    expect(
      slackAdapter.verify(
        {
          ...delivery,
          headers: { ...delivery.headers, "x-slack-request-timestamp": String(now / 1000) },
        },
        secrets,
        now,
      ),
    ).toMatchObject({ ok: false, code: "bad_signature" });
    expect(
      slackAdapter.verify(signed(fixtures[3], slack, now + 301_000), secrets, now),
    ).toMatchObject({ ok: false, code: "stale" });
  });

  it("parses Slack Socket Mode payloads and returns a signed URL challenge", () => {
    expect(
      slackAdapter.parse({
        sourceId,
        provider: "slack",
        auth: "connection",
        transport: "socket_mode",
        eventKey: slackMention.event_id,
        receivedAt: now,
        headers: {},
        body: encoder.encode(JSON.stringify(slackMention)),
      }),
    ).toMatchObject({
      ok: true,
      observations: [
        {
          type: "slack.app_mention",
          actor: {
            identity: { kind: "slack", team: slackCommand.team_id, user: slackCommand.user_id },
          },
        },
      ],
    });
    const escaped = {
      ...slackMention,
      event: { ...slackMention.event, text: "Fix List&lt;T&gt; when a &amp;&amp; b, not &amp;lt;" },
    };
    expect(
      slackAdapter.parse({
        sourceId,
        provider: "slack",
        auth: "connection",
        transport: "socket_mode",
        eventKey: slackMention.event_id,
        receivedAt: now,
        headers: {},
        body: encoder.encode(JSON.stringify(escaped)),
      }),
    ).toMatchObject({ observations: [{ title: "Fix List<T> when a && b, not &lt;" }] });
    const verified = slackAdapter.verify(
      signed(fixtures[3], { type: "url_verification", challenge: "test-challenge" }),
      secrets,
      now,
    );
    if (!verified.ok) throw Error(verified.message);
    expect(slackAdapter.parse(verified.delivery)).toMatchObject({
      ok: true,
      observations: [],
      reply: { status: 200, body: "test-challenge" },
    });
  });
});

it("ignores an authenticated unsupported Sentry resource", () => {
  const incoming = signed(fixtures[0], {
    action: "created",
    data: { installation: { id: "123" } },
  });
  const result = sentryAdapter.verify(
    { ...incoming, headers: { ...incoming.headers, "sentry-hook-resource": "installation" } },
    secrets,
    now,
  );
  if (!result.ok) throw Error(result.message);
  expect(sentryAdapter.parse(result.delivery)).toMatchObject({ ok: true, observations: [] });
});
