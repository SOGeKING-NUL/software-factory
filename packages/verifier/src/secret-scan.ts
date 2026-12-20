import { createHash } from "node:crypto";
import type { ChangeFile, GateEvaluator, GateFinding } from "@agentrail/gates";
import { VerifierError } from "./checkout.ts";
import { GITLEAKS_VERSION } from "./gitleaks.ts";
import { inExecution, relativePath } from "./workspace.ts";

const text = new TextDecoder("utf-8", { fatal: true });
const encode = new TextEncoder();

function patchPath(header: string) {
  if (!header.startsWith('"')) return header.split("\t")[0]?.slice(2);
  // Git quotes non-ASCII bytes with octal escapes, and controls with C escapes.
  const closing = /^"((?:[^"\\]|\\.)*)"/.exec(header)?.[1];
  if (closing === undefined) return undefined;
  const escapes: Record<string, number> = {
    a: 7,
    b: 8,
    t: 9,
    n: 10,
    v: 11,
    f: 12,
    r: 13,
    '"': 34,
    "\\": 92,
  };
  const bytes: number[] = [];
  for (const match of closing.matchAll(/\\([0-7]{3}|.)|([^\\]+)/g)) {
    const escaped = match[1];
    if (escaped) bytes.push(escapes[escaped] ?? Number.parseInt(escaped, 8));
    else for (const byte of encode.encode(match[2] ?? "")) bytes.push(byte);
  }
  return text.decode(Uint8Array.from(bytes)).slice(2);
}

export function addedLineNumbers(patch: string, paths: ReadonlySet<string>) {
  const additions = new Map<string, Set<number>>();
  let path: string | undefined;
  let next = 0;
  let oldLeft = 0;
  let newLeft = 0;
  for (const line of patch.split("\n")) {
    if (oldLeft || newLeft) {
      if (line.startsWith("\\")) continue;
      if (line.startsWith("+") && newLeft > 0) {
        const numbers = path ? additions.get(path) : undefined;
        numbers?.add(next);
        next++;
        newLeft--;
      } else if (line.startsWith("-") && oldLeft > 0) {
        oldLeft--;
      } else if (line.startsWith(" ") && oldLeft > 0 && newLeft > 0) {
        next++;
        newLeft--;
        oldLeft--;
      } else {
        throw new VerifierError("Secret scan received a malformed or incomplete diff");
      }
    } else if (line.startsWith("diff --git ")) {
      path = undefined;
    } else if (line.startsWith("+++ ")) {
      path = patchPath(line.slice(4));
      if (path && paths.has(path) && !additions.has(path)) additions.set(path, new Set());
    } else if (line.startsWith("@@ ")) {
      const hunk = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (!hunk) throw new VerifierError("Secret scan received a malformed diff hunk");
      oldLeft = Number(hunk[1] ?? 1);
      next = Number(hunk[2]);
      newLeft = Number(hunk[3] ?? 1);
    }
  }
  if (oldLeft || newLeft) throw new VerifierError("Secret scan received an incomplete diff hunk");
  return additions;
}

/** Paths whose entry at head is a submodule: a commit id, with no content in this repository. */
function submodulePaths(patch: string) {
  const paths = new Set<string | undefined>();
  // Lines inside a hunk start with "+", "-", " " or "\\", so file content can't look like a header.
  for (const section of patch.split(/^diff --git /m).slice(1)) {
    const header = section.split(/^@@ /m, 1)[0] ?? "";
    if (/^(?:new file mode|new mode|index \S+) 160000$/m.test(header))
      paths.add(patchPath(/^\+\+\+ (.*)$/m.exec(header)?.[1] ?? ""));
  }
  return paths;
}

function addedContent(file: ChangeFile, bytes: Uint8Array, lines: ReadonlySet<number> | undefined) {
  if (file.status === "added" || file.binary) return bytes;
  if (!lines || lines.size !== file.added) {
    throw new VerifierError("Secret scan could not account for all added lines in the diff");
  }
  const content = new Uint8Array(bytes.length);
  let line = 1;
  let size = 0;
  for (const byte of bytes) {
    if (byte === 10 || lines.has(line)) content[size++] = byte;
    if (byte === 10) line++;
  }
  if ([...lines].some((number) => number < 1 || number > line)) {
    throw new VerifierError("Secret scan diff does not match the head file");
  }
  return content.subarray(0, size);
}

// Scanner output may contain matched source text even with redaction enabled. Keep the raw
// report in this disposable box and project only approved fields before exporting evidence.
const scan = `
import json, os, pathlib, subprocess, sys

try:
    root = pathlib.Path("input").resolve(strict=True)
    control = pathlib.Path("control").resolve(strict=True)
    scanner = control / "gitleaks"
    scanner.chmod(0o700)
    env = { "PATH": os.defpath, "HOME": str(control) }
    raw = control / "raw.json"
    status = subprocess.run([
        str(scanner), "dir", str(root), "--no-banner", "--redact=100",
        "--ignore-gitleaks-allow", "--config", str(control / "rules.toml"),
        "--gitleaks-ignore-path", str(control / "empty"),
        "--report-format=json", "--report-path", str(raw), "--exit-code=3",
    ], cwd=control, env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode
    if status not in (0, 3):
        sys.exit(2)
    if raw.exists():
        with raw.open("rb") as report:
            data = report.read(4 * 1024 * 1024 + 1)
        if len(data) > 4 * 1024 * 1024:
            sys.exit(2)
        findings = json.loads(data)
    else:
        findings = []
    if (status == 3) != bool(findings):
        sys.exit(2)
    projected = [{
        "path": str(pathlib.Path(finding["File"]).resolve().relative_to(root)),
        "line": finding["StartLine"]
    } for finding in findings]
    (control / "findings.json").write_text(json.dumps(projected))
    sys.exit(status)
except Exception:
    sys.exit(2)
`;

export const secretScanEvaluator: GateEvaluator = {
  kinds: ["builtin.secret_scan"],
  tier: "execution",
  evaluate(ctx) {
    return inExecution(ctx, async (workspace, signal, evidence) => {
      const files = ctx.change.files.filter(
        (file) =>
          file.status === "added" || (file.status !== "removed" && (file.binary || file.added > 0)),
      );
      if (!files.length) return { result: "pass", summary: "No added content to scan" };
      const write = workspace.writeFile?.bind(workspace);
      if (!write || !workspace.installScanner)
        throw new VerifierError("Secret scan needs a dedicated verifier scanner");
      const modified = new Set(
        files.filter((file) => file.status !== "added" && !file.binary).map((file) => file.path),
      );
      const additions = modified.size
        ? addedLineNumbers(await ctx.reader.patch(), modified)
        : new Map();
      await workspace.installScanner();
      let written = 0;
      for (const file of files) {
        signal.throwIfAborted();
        const path = relativePath(file.path);
        if (path === "." || path !== file.path)
          throw new VerifierError("Secret scan received an invalid file path");
        const bytes = await ctx.reader.readFile("head", path);
        if (!bytes) {
          if (submodulePaths(await ctx.reader.patch()).has(path)) continue;
          throw new VerifierError("Secret scan could not read an added or modified file at head");
        }
        await write("head", `input/${path}`, addedContent(file, bytes, additions.get(path)));
        written++;
      }
      if (!written) return { result: "pass", summary: "No added content to scan" };
      await write("head", "control/rules.toml", encode.encode("[extend]\nuseDefault = true\n"));
      const result = await workspace.exec(
        "head",
        {
          argv: ["python3", "-c", scan],
          timeoutMs: ctx.gate.timeoutMs,
        },
        signal,
      );
      if (result.reason === "timeout") return { result: "fail", summary: "Secret scan timed out" };
      if (result.reason !== "exit" || (result.code !== 0 && result.code !== 3)) {
        return {
          result: "error",
          summary: `Pinned gitleaks ${GITLEAKS_VERSION} could not complete the scan`,
        };
      }
      const report = await workspace.readFile("head", "control/findings.json");
      const matches = report ? JSON.parse(text.decode(report)) : undefined;
      if (!Array.isArray(matches) || (result.code === 3) !== Boolean(matches.length)) {
        return { result: "error", summary: "Secret scan produced no valid findings report" };
      }
      const findings: GateFinding[] = [];
      const scannedPaths = new Set(files.map((file) => file.path));
      for (const match of matches) {
        if (
          !scannedPaths.has(match?.path) ||
          !Number.isSafeInteger(match?.line) ||
          match.line < 1
        ) {
          return { result: "error", summary: "Secret scan reported an invalid source location" };
        }
        findings.push({
          severity: "high",
          message: "Gitleaks detected a potential secret",
          path: match.path,
          line: match.line,
        });
      }
      if (!findings.length)
        return { result: "pass", summary: "No secrets detected in added content" };
      const locations = findings.map(({ path, line }) => [path, line]);
      evidence.push(
        await ctx.evidence.put({
          kind: "findings",
          label: "Gitleaks locations",
          mediaType: "application/json",
          content: JSON.stringify(locations),
        }),
      );
      return {
        result: "fail",
        summary: `Gitleaks found ${findings.length} potential secret${findings.length === 1 ? "" : "s"}`,
        findings,
        fingerprint: createHash("sha256")
          .update(
            JSON.stringify([ctx.gate.name, locations.map((item) => JSON.stringify(item)).sort()]),
          )
          .digest("hex"),
      };
    });
  },
};
