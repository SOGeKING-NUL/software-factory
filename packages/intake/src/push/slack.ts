import type { ExternalActor } from "../contract.ts";
import {
  epochSeconds,
  ignored,
  jsonObject,
  malformed,
  object,
  observe,
  type Payload,
  signedAdapter,
  string,
  textBody,
} from "./signature.ts";

function decode(bytes: Uint8Array): Payload | undefined {
  const text = textBody(bytes);
  if (text === undefined) return undefined;
  if (text.trimStart().startsWith("{")) return jsonObject(text);
  const params = new URLSearchParams(text);
  const payload = Object.fromEntries(params);
  // Duplicate keys are ambiguous. Form interactions wrap their JSON in a single payload field.
  if (params.size !== Object.keys(payload).length) return undefined;
  if (payload.payload !== undefined) return jsonObject(payload.payload);
  return payload;
}

function slackActor(team: string, user: unknown, bot: boolean): ExternalActor | undefined {
  if (typeof user !== "string" || !user.length) return undefined;
  if (!bot && /^[TE][A-Z0-9]{2,}$/.test(team) && /^[UW][A-Z0-9]{2,}$/.test(user))
    return { identity: { kind: "slack", team, user } };
  return { externalId: user, bot };
}

export const slackAdapter = signedAdapter({
  provider: "slack",
  types: ["slack.command", "slack.app_mention"],
  signatureHeader: "x-slack-signature",
  mode: "slack",
  signedWindowMs: 300_000,
  decode,
  inspect(body) {
    const eventKey = body.type === "event_callback" ? string(body.event_id) : undefined;
    const messageTs = string(object(body.event)?.ts);
    const eventTime =
      messageTs && /^\d+(?:\.\d+)?$/.test(messageTs)
        ? epochSeconds(Number(messageTs))
        : epochSeconds(body.event_time);
    const occurredAt = body.type === "event_callback" ? eventTime : undefined;
    return {
      ...(eventKey === undefined ? {} : { eventKey }),
      ...(occurredAt === undefined ? {} : { occurredAt }),
    };
  },
  parse(body, delivery) {
    if (body.type === "url_verification") {
      const challenge = string(body.challenge);
      if (!challenge) return malformed("Missing Slack URL challenge");
      return {
        ok: true,
        observations: [],
        reply: {
          status: 200,
          headers: { "content-type": "text/plain; charset=utf-8" },
          body: challenge,
        },
      };
    }

    const event = body.type === "event_callback" ? object(body.event) : undefined;
    const mention = event?.type === "app_mention";
    const command = string(body.command);
    if (!(mention || command)) return ignored();
    const team = string(body.team_id);
    const channel = string(mention ? event?.channel : body.channel_id);
    const externalId = string(mention ? body.event_id : body.trigger_id) ?? delivery.eventKey;
    if (!team || !channel) return malformed("Missing Slack workspace or channel");
    const actor = slackActor(
      team,
      mention ? event?.user : body.user_id,
      mention && (event?.bot_id !== undefined || event?.subtype === "bot_message"),
    );
    // Slack escapes these three characters in message text; `&amp;` goes last so `&amp;lt;` stays `&lt;`.
    const said = mention
      ? string(event?.text)
          ?.replaceAll("&lt;", "<")
          .replaceAll("&gt;", ">")
          .replaceAll("&amp;", "&")
      : string(body.text);
    const message = said?.trim();
    return {
      ok: true,
      observations: [
        observe(delivery, {
          type: mention ? "slack.app_mention" : "slack.command",
          externalId,
          title: message || command || "Slack mention",
          ...(actor === undefined ? {} : { actor }),
          fields: { team, channel, ...(command === undefined ? {} : { command }) },
        }),
      ],
      ...(command ? { reply: { status: 200 } } : {}),
    };
  },
});
