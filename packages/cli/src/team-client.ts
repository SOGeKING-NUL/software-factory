/**
 * The owner socket, from the CLI's side (ADR-0015): `factory team` and `factory login` send HTTP
 * over the 0600 Unix socket `factory up` serves in its 0700 state directory. Reaching the socket
 * is the proof that the caller is the host's owner, which plain loopback TCP isn't in team mode.
 *
 * The convention, shared with P2-20 (`factory up`) and P2-21 (the server): the socket is
 * `<state dir>/owner.sock`, and the state directory is found as `factory up` finds it
 * (`--state-dir`, else `defaultStateDir`).
 */
import { lstat } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { AccessError, DirectoryRefusal, Role } from "@agentrail/contracts";
import { send } from "@agentrail/net";
import { defaultStateDir } from "./up.ts";

/** The owner socket's file name inside the state directory. */
export const OWNER_SOCKET = "owner.sock";

/**
 * Headers every owner-socket request carries. A Unix socket has no host or port, so the CLI names
 * `localhost` and sends the matching Origin, which the server's CSRF rule asks of every POST.
 */
export const OWNER_SOCKET_HEADERS: Readonly<Record<string, string>> = {
  host: "localhost",
  origin: "http://localhost",
  accept: "application/json",
};

/** How long a command waits for `factory up` to answer. */
export const OWNER_SOCKET_TIMEOUT_MS = 15_000;

export function ownerSocketPath(cwd: string, stateDir: string | undefined): string {
  return join(stateDir !== undefined ? resolve(cwd, stateDir) : defaultStateDir(cwd), OWNER_SOCKET);
}

export type OwnerResponse = { status: number; body: unknown };

/** Why the request got no answer. The message is for people; `kind` is for tests. */
export type OwnerUnreachable = {
  kind: "no_socket" | "not_a_socket" | "foreign_socket" | "not_listening" | "timeout";
  message: string;
};

export type OwnerResult =
  | { ok: true; value: OwnerResponse }
  | { ok: false; error: OwnerUnreachable };

const START_HINT =
  "Start `factory up` (with --state-dir if it keeps its state elsewhere), or pass the --state-dir it uses.";

/** What every owner-socket command says when `factory up` isn't there to answer. */
export const noOwnerSocket = (socketPath: string) =>
  `factory up isn't running here: there is no owner socket at ${socketPath}. ${START_HINT}`;
export const ownerNotListening = (socketPath: string) =>
  `factory up isn't running here: nothing answers on ${socketPath} (the socket is left over from a factory up that stopped). ${START_HINT}`;

/**
 * POSTs `body` as JSON to `path` on the owner socket. Never throws. The answer's body is parsed as
 * JSON (undefined when it isn't), and never echoed by this module: a login code travels in it.
 */
export async function postOwner(
  socketPath: string,
  path: string,
  body: unknown,
  options: { timeoutMs?: number } = {},
): Promise<OwnerResult> {
  const unreachable = (kind: OwnerUnreachable["kind"], message: string): OwnerResult => ({
    ok: false,
    error: { kind, message },
  });
  try {
    const stat = await lstat(socketPath);
    if (!stat.isSocket())
      return unreachable(
        "not_a_socket",
        `${socketPath} is not a socket, so it isn't factory up's owner socket. ${START_HINT}`,
      );
    const uid = process.getuid?.();
    if (uid !== undefined && stat.uid !== uid)
      return unreachable(
        "foreign_socket",
        `${socketPath} belongs to another user (uid ${stat.uid}), so it can't be your factory up's owner socket. Nothing was sent.`,
      );
  } catch {
    return unreachable("no_socket", noOwnerSocket(socketPath));
  }
  const timeoutMs = options.timeoutMs ?? OWNER_SOCKET_TIMEOUT_MS;
  const result = await send({
    socketPath,
    method: "POST",
    path,
    headers: { ...OWNER_SOCKET_HEADERS, "content-type": "application/json" },
    body: JSON.stringify(body),
    timeoutMs,
  });
  if (!result.ok) {
    if (result.error.code === "timeout")
      return unreachable(
        "timeout",
        `factory up didn't answer on ${socketPath} within ${timeoutMs < 1000 ? `${timeoutMs} ms` : `${Math.round(timeoutMs / 1000)} s`}. Is it stuck? It may still have acted on the request: check before you retry.`,
      );
    return unreachable("not_listening", ownerNotListening(socketPath));
  }
  const text = new TextDecoder().decode(result.value.body);
  let parsed: unknown;
  try {
    parsed = text === "" ? undefined : JSON.parse(text);
  } catch {
    parsed = undefined;
  }
  return { ok: true, value: { status: result.value.status, body: parsed } };
}

const ACCESS_REFUSALS = new Set<string>([
  "unauthenticated",
  "role_required",
  "not_own_run",
  "restricted",
  "read_only_replica",
  "not_a_person",
  "replica_syncing",
]);
const DIRECTORY_REFUSALS = new Set<string>([
  "duplicate",
  "unknown_user",
  "last_admin",
  "unknown_member",
  "unstable_identity",
]);

function record(body: unknown): Record<string, unknown> {
  return typeof body === "object" && body !== null && !Array.isArray(body)
    ? (body as Record<string, unknown>)
    : {};
}

/** The server's own `error` text, when it sent one; trimmed so a long body can't flood a terminal. */
function serverText(body: unknown): string | undefined {
  const error = record(body).error;
  return typeof error === "string" && error !== "" ? error.slice(0, 500) : undefined;
}

/**
 * How much of an answer's body a diagnostic may repeat. `fixed` repeats none of it: the sentence
 * is chosen by the HTTP status and a code this CLI knows, and nothing the server wrote is copied
 * (`factory login`, whose answers can carry a login code). The default also quotes the server's
 * `error` text and the coordinator it names, which help with a directory change.
 */
export type Diagnostics = { fixed?: boolean };

const ROLES = new Set<string>(["admin", "maintainer", "approver", "requester", "viewer"]);

function withServer(message: string, body: unknown, how: Diagnostics): string {
  const text = how.fixed ? undefined : serverText(body);
  return text ? `${message} (factory up said: ${text})` : message;
}

function coordinatorHint(body: unknown, how: Diagnostics): string {
  if (how.fixed) return "the coordinator";
  const coordinator = record(record(body).coordinator);
  const node = typeof coordinator.node === "string" ? coordinator.node : undefined;
  const url = typeof coordinator.url === "string" ? coordinator.url : undefined;
  if (!node) return "the coordinator";
  return url ? `the coordinator, ${node} (${url})` : `the coordinator, ${node}`;
}

/** A 401, 403 or 503 refusal (`AccessError`), as a sentence for the person who ran the command. */
export function describeAccessError(
  body: unknown,
  what: string,
  how: Diagnostics = {},
): string | undefined {
  const { code, needs } = record(body) as Partial<AccessError>;
  if (typeof code !== "string" || !ACCESS_REFUSALS.has(code)) return undefined;
  switch (code) {
    case "unauthenticated":
      return withServer(
        `factory up didn't accept the owner socket as proof of who you are, so it refused to ${what}.`,
        body,
        how,
      );
    case "role_required": {
      // Only roles this CLI knows: `needs` is the server's, and is never copied as it came.
      const roles = (Array.isArray(needs) ? (needs as unknown[]) : []).filter(
        (role): role is Role => typeof role === "string" && ROLES.has(role),
      );
      return withServer(
        `You may not ${what}: it needs the ${roles.length ? roles.join(" or ") : "admin"} role, and the owner socket's user doesn't hold it.`,
        body,
        how,
      );
    }
    case "not_own_run":
      return withServer(`You may not ${what}: it acts on someone else's run.`, body, how);
    case "restricted":
      return withServer(`You may not ${what}: it reads restricted data.`, body, how);
    case "read_only_replica":
      return `This factory is a read-only replica, so it can't ${what}. Run the command on ${coordinatorHint(body, how)}.`;
    case "not_a_person":
      return withServer(
        `factory up refused to ${what}: the caller is a node, not a person.`,
        body,
        how,
      );
    case "replica_syncing":
      return `This replica is still copying the coordinator's history and can't ${what} yet. Try again shortly, or use ${coordinatorHint(body, how)}.`;
  }
  return undefined;
}

/** A 409 directory refusal (`DirectoryRefusal`), as a sentence. */
export function describeDirectoryRefusal(body: unknown): string | undefined {
  const code = record(body).code;
  if (typeof code !== "string" || !DIRECTORY_REFUSALS.has(code)) return undefined;
  switch (code as DirectoryRefusal) {
    case "duplicate":
      return withServer(
        "The directory refused the change: that id is taken, or an identity is already bound to another user (unbind it there first). For `team init`, the team directory already exists.",
        body,
        {},
      );
    case "unknown_user":
      return withServer(
        "The directory refused the change: it has no user with that id (`factory team add` adds one).",
        body,
        {},
      );
    case "last_admin":
      return withServer(
        "The directory refused the change: it would leave the team with no active admin. Make someone else an admin first.",
        body,
        {},
      );
    case "unknown_member":
      return withServer(
        "The directory refused the change: the group names a user the directory doesn't have.",
        body,
        {},
      );
    case "unstable_identity":
      return withServer(
        "The directory refused the change: admins, maintainers and approvers must be bound by stable ids. Give GitHub identities their numeric id (--github login:12345) and tailnet identities their user id (--tailnet login:67890).",
        body,
        {},
      );
  }
  return undefined;
}

/** Any non-2xx answer that isn't one of the refusals above. */
export function describeOtherStatus(
  status: number,
  body: unknown,
  what: string,
  how: Diagnostics = {},
): string {
  if (status === 400)
    return withServer(`factory up rejected the request to ${what} as malformed.`, body, how);
  if (status === 401 || status === 403)
    return withServer(`factory up refused to ${what} (${status}).`, body, how);
  return withServer(`factory up couldn't ${what}: it answered ${status}.`, body, how);
}
