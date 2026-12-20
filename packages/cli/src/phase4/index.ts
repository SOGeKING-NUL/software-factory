import { lstat } from "node:fs/promises";
import { API_PREFIX, type AuthorityFence, type SwitchTarget } from "@agentrail/contracts";
import { send } from "@agentrail/net";
import { PHASE4_COMMANDS, PHASE4_OPTIONS_LINE, PHASE4_USAGE_LINES } from "./usage.ts";

type Answer = { status: number; body: unknown };
type Request = (path: string, body?: unknown) => Promise<Answer>;
export type Phase4CommandDeps = {
  request: Request;
  out(text: string): void;
  err(text: string): void;
};

const commands = PHASE4_COMMANDS;
const usage = `${PHASE4_USAGE_LINES.join("\n")}\nOptions: ${PHASE4_OPTIONS_LINE}\n`;
const data = (value: unknown) =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};

export function isPhase4Command(argv: readonly string[]) {
  const [group] = argv;
  return argv[0] === "replay"
    ? argv[1] === "compare"
    : Object.keys(commands).some((cmd) => cmd.startsWith(`${group} `));
}

class Refusal extends Error {
  readonly status: number;
  constructor(status: number, reason: string) {
    super(reason);
    this.status = status;
  }
}

function terminal(value: string) {
  return Array.from(value, (char) => {
    const code = char.charCodeAt(0);
    return code < 32 || (code >= 127 && code <= 159) ? " " : char;
  }).join("");
}

function human(value: unknown, indent = ""): string {
  if (Array.isArray(value)) return value.map((item) => human(item, indent)).join("\n");
  if (value === null || typeof value !== "object")
    return `${indent}${terminal(String(value ?? "Unavailable"))}`;
  return Object.entries(value)
    .map(([name, item]) => {
      const label =
        {
          generation: "Active generation",
          teamSwitchGen: "Workflow switch generation",
          globalSwitchGen: "Factory switch generation",
          eventId: "Applied receipt",
        }[name] ?? name.replace(/[A-Z]/g, (letter: string) => ` ${letter.toLowerCase()}`);
      if (Array.isArray(item) && item.length === 0) return `${indent}${label}: None`;
      return item !== null && typeof item === "object"
        ? `${indent}${label}\n${human(item, indent + "  ")}`
        : `${indent}${label}: ${typeof item === "string" ? terminal(item) : (item ?? "Unavailable")}`;
    })
    .join("\n");
}

export async function runPhase4Command(
  argv: readonly string[],
  deps: Phase4CommandDeps,
): Promise<number> {
  const json = argv.includes("--json");
  const args: string[] = [];
  let digest: string | undefined;
  for (const [index, arg] of argv.entries()) {
    if (arg === "--policy-digest") digest = argv[index + 1];
    else if (arg !== "--json" && argv[index - 1] !== "--policy-digest") args.push(arg);
  }
  const [group, sub, id, a, b, reason, extra] = args;
  const command = `${group} ${sub}`;
  const path = encodeURIComponent(id ?? "");
  const query = digest === undefined ? "" : `?policyDigest=${encodeURIComponent(digest)}`;
  const base = `${API_PREFIX}/operator`;
  const request = async (suffix: string, body?: unknown) => {
    const reply = await deps.request(base + suffix, body);
    if (reply.status < 200 || reply.status >= 300) {
      const { error, code } = data(reply.body);
      throw new Refusal(
        reply.status,
        typeof error === "string"
          ? error
          : typeof code === "string"
            ? code
            : `HTTP ${reply.status}`,
      );
    }
    return reply.body;
  };
  const readScope = async () => data(await request(`/autonomy/${path}${query}`));
  const usageError = () => {
    deps.err(usage);
    return 2;
  };
  if ((argv.includes("--policy-digest") && !digest) || extra || id === "." || id === "..")
    return usageError();
  try {
    let result: unknown;
    switch (command) {
      case "autonomy status":
        if (a) return usageError();
        result = id ? await readScope() : await request("");
        break;
      case "autonomy eligibility":
        if (!id || a) return usageError();
        result = await request(`/autonomy/${path}/eligibility${query}`);
        break;
      case "autonomy demote":
      case "autonomy promote": {
        if (!id || !a?.trim() || b || (sub === "promote" && a !== "shadow" && a !== "auto"))
          return usageError();
        const state = await readScope();
        const expectedFence = state.fence as AuthorityFence;
        const cohort = data(data(state.promotion).cohort);
        if (sub === "promote" && typeof cohort.cohortDigest !== "string")
          throw new Refusal(409, "insufficient_data");
        result = await request(
          `/autonomy/${path}/${sub}`,
          sub === "demote"
            ? { expectedFence, reason: a }
            : { expectedFence, mode: a, cohortDigest: cohort.cohortDigest },
        );
        break;
      }
      case "autonomy kill":
      case "autonomy resume": {
        const expectedGeneration = Number(a);
        if (
          !id ||
          !a ||
          !/^\d+$/.test(a) ||
          !Number.isSafeInteger(expectedGeneration) ||
          !b?.trim() ||
          reason
        )
          return usageError();
        const target: SwitchTarget =
          id === "global" ? { kind: "global" } : ((await readScope()).target as SwitchTarget);
        result = await request("/switch", {
          target,
          expectedGeneration,
          enabled: sub === "kill",
          reason: b,
        });
        break;
      }
      case "audit list":
        if (!id || a) return usageError();
        result = await request(`/audit/${path}${query}`);
        break;
      case "audit decide": {
        if (!id || !a || (b !== "pass" && b !== "fail") || !reason?.trim()) return usageError();
        const policyDigest = digest ?? data((await readScope()).fence).policyDigest;
        result = await request(`/audit/${path}/decide`, {
          policyDigest,
          auditId: a,
          outcome: b,
          reason,
        });
        break;
      }
      case "calibration show":
      case "replay compare":
      case "evidence show":
      case "opaque resolve":
        if (!id || a) return usageError();
        result = await request(`/${group === "opaque" ? "opaque-refs" : group}/${path}`);
        break;
      default:
        return usageError();
    }
    deps.out(`${json ? JSON.stringify(result) : human(result)}\n`);
    return 0;
  } catch (error) {
    const status = error instanceof Refusal ? error.status : undefined;
    const message = error instanceof Error ? error.message : String(error);
    if (json) deps.out(`${JSON.stringify({ ok: false, status, error: message })}\n`);
    else deps.err(`${status ? `HTTP ${status} ` : ""}${terminal(message)}\n`);
    return 1;
  }
}

/** CLI entry point using the same authenticated local socket as factory team. */
export async function runPhase4OwnerCommand(argv: readonly string[], cwd = process.cwd()) {
  const index = argv.indexOf("--state-dir");
  const stateDir = index < 0 ? undefined : argv[index + 1];
  if (index >= 0 && (!stateDir || stateDir.startsWith("--"))) {
    process.stderr.write(usage);
    return 2;
  }
  const args = argv.filter((_, i) => index < 0 || (i !== index && i !== index + 1));
  const {
    OWNER_SOCKET_HEADERS,
    OWNER_SOCKET_TIMEOUT_MS,
    noOwnerSocket,
    ownerNotListening,
    ownerSocketPath,
  } = await import("../team-client.ts");
  const socketPath = ownerSocketPath(cwd, stateDir);
  return runPhase4Command(args, {
    out: (line) => process.stdout.write(line),
    err: (line) => process.stderr.write(line),
    async request(path, body) {
      const stat = await lstat(socketPath).catch((error: NodeJS.ErrnoException) => {
        throw error.code === "ENOENT" ? Error(noOwnerSocket(socketPath)) : error;
      });
      if (!stat.isSocket() || (process.getuid && stat.uid !== process.getuid()))
        throw Error("Owner socket is unavailable.");
      const result = await send({
        socketPath,
        method: body === undefined ? "GET" : "POST",
        path,
        headers: { ...OWNER_SOCKET_HEADERS, "content-type": "application/json" },
        timeoutMs: OWNER_SOCKET_TIMEOUT_MS,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      if (!result.ok)
        throw Error(
          result.error.code === "unreachable"
            ? ownerNotListening(socketPath)
            : result.error.message,
        );
      let decoded: unknown;
      try {
        decoded = JSON.parse(new TextDecoder().decode(result.value.body));
      } catch {
        throw new Refusal(result.value.status, "invalid_server_response");
      }
      return { status: result.value.status, body: decoded };
    },
  });
}
