/**
 * REVIEW P1-R1b: proofs for the verifier findings in docs/reviews/p1-r1b-codex-code.md.
 *
 * Every test here fails on the code as reviewed (main at 0b67cc3).
 *
 * None of them needs Docker: the sandbox is a fake `SandboxProvider`, and the test reports are
 * the ones real pytest 9.0.3, Vitest 5.1.1 and Go 1.24.1 wrote for the same changes (recorded
 * with `isolation: "local"`, then shortened).
 */
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Change, ChangeFile, ExecResult } from "@agentrail/gates";
import type { Sandbox, SandboxProvider, SandboxSpec } from "@agentrail/sandbox";
import { describe, expect, it, vi } from "vitest";
import {
  createFailToPassEvaluator,
  createVerifierProvider,
  type ExecutionWorkspace,
  secretScanEvaluator,
} from "../../src/index.ts";
import { decode, encode, evidenceRecorder, fakeChange, gateContext, reader } from "../harness.ts";

const exec = promisify(execFile);
const MiB = 1024 * 1024;

const exit = (code = 0): ExecResult => ({
  code,
  reason: "exit",
  stdout: "",
  stderr: "",
  durationMs: 1,
});

function fakeWorkspace() {
  return {
    verifyCommands: {},
    exec: vi.fn<ExecutionWorkspace["exec"]>(async () => exit()),
    readFile: vi.fn<ExecutionWorkspace["readFile"]>(async () => null),
    writeFile: vi.fn<NonNullable<ExecutionWorkspace["writeFile"]>>(async () => {}),
    installScanner: vi.fn(async () => {}),
    async dispose() {},
  };
}

/** A repository with two commits, for the host-side checkout the provider stages. */
async function twoCommits() {
  const dir = await mkdtemp(join(tmpdir(), "sf-p1-f2-verifier-"));
  const git = async (args: string[]) =>
    (
      await exec("git", args, {
        cwd: dir,
        env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
      })
    ).stdout.trim();
  const commit = async (name: string) => {
    await writeFile(join(dir, name), `${name}\n`);
    await git(["add", "."]);
    await git([
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.test",
      "commit",
      "-m",
      name,
    ]);
    return git(["rev-parse", "HEAD"]);
  };
  await git(["init", "--template="]);
  const base = await commit("base.txt");
  const head = await commit("head.txt");
  const change: Change = {
    ...fakeChange,
    repo: { ...fakeChange.repo, url: dir },
    base: { ...fakeChange.base, sha: base },
    head: { ...fakeChange.head, sha: head },
  };
  return { change, dispose: () => rm(dir, { recursive: true, force: true }) };
}

/** A sandbox whose every command prints `stdoutBytes` of output. It records each spec. */
function fakeSandboxes(stdoutBytes = 0) {
  const specs: SandboxSpec[] = [];
  const chunk = new Uint8Array(MiB).fill(120);
  const provider: SandboxProvider = {
    id: "review-fake",
    capabilities: () => ({
      pauseResume: false,
      fork: false,
      snapshots: false,
      exposedPorts: false,
      egressControl: true,
      secretInjection: false,
      gpu: false,
      persistentVolumes: false,
      warmPool: false,
      costReport: false,
    }),
    async create(spec) {
      specs.push(spec);
      const box: Sandbox = {
        id: `box-${specs.length}`,
        async exec() {
          return {
            stdout: (async function* () {
              for (let sent = 0; sent < stdoutBytes; sent += chunk.length) yield chunk;
            })(),
            stderr: (async function* () {})(),
            exit: Promise.resolve({ reason: "exit", code: 0 }),
            async kill() {},
          };
        },
        files: {
          read: async () => new Uint8Array(),
          async write() {},
          list: async () => [],
          async putTar(_path, chunks) {
            for await (const _ of chunks) {
              // Drain the checkout archive.
            }
          },
          async *getTar() {},
        },
        async expose() {
          throw new Error("not exposed");
        },
        async stop() {},
        async destroy() {},
      };
      return box;
    },
    list: async () => [],
  };
  return { provider, specs };
}

describe("VFR-01: command output is held in memory and stored without a limit", () => {
  it("VFR-01: one command's output is bounded before it reaches memory and evidence", async () => {
    const emitted = 64 * MiB;
    const fixture = await twoCommits();
    const { evidence, stored } = evidenceRecorder();
    const signal = new AbortController().signal;
    const workspace = await createVerifierProvider({
      evidence,
      sandboxProvider: fakeSandboxes(emitted).provider,
      namePrefix: "sf-p1-f2-verifier",
    })(fixture.change, { signal });
    try {
      const result = await workspace.exec("head", { argv: ["yes"] }, signal);
      // The value returned to the gate is capped (64 KiB)...
      expect(result.stdout.length).toBeLessThanOrEqual(64 * 1024);
      // Evidence has a separate cap and tells the reader when output was truncated.
      const largest = Math.max(...stored.map((entry) => entry.content.length));
      expect(largest).toBeLessThanOrEqual(16 * MiB);
      expect(
        decode(stored.find((entry) => entry.label.endsWith("stdout"))?.content ?? ""),
      ).toContain("[Output truncated:");
    } finally {
      await workspace.dispose();
      await fixture.dispose();
    }
  });
});

describe("VFR-02: a modified file GitHub reports as binary is never scanned", () => {
  it("VFR-02: secret_scan hands a modified binary file to the scanner", async () => {
    // A text file becomes "binary" for git and GitHub with one NUL byte in its first 8,000
    // bytes, or through a `-diff` attribute. The pull request file list then says 0 additions
    // and has no patch, which packages/github maps to `binary: true`.
    const file: ChangeFile = {
      path: "config/settings.py",
      status: "modified",
      added: 0,
      removed: 0,
      binary: true,
    };
    const workspace = fakeWorkspace();
    workspace.readFile.mockResolvedValue(encode("[]"));
    const outcome = await secretScanEvaluator.evaluate(
      gateContext(
        { kind: "builtin.secret_scan", enforcement: "hard_mandatory" },
        {
          workspace,
          change: { ...fakeChange, files: [file] },
          reader: reader({ [file.path]: '# \u0000\nAPI_TOKEN = "test-token-not-a-real-secret"\n' }),
        },
      ),
    );
    // Got: { result: "pass", summary: "No added content to scan" } and no call at all.
    expect(outcome.summary).not.toBe("No added content to scan");
    expect(workspace.writeFile).toHaveBeenCalledWith(
      "head",
      `input/${file.path}`,
      expect.anything(),
    );
  });
});

describe("VFR-03: fail_to_pass cannot pass when the new test cannot load on base", () => {
  const spec = { kind: "builtin.fail_to_pass", enforcement: "hard_mandatory" } as const;
  const added = (path: string): ChangeFile => ({
    path,
    status: "added",
    added: 4,
    removed: 0,
    binary: false,
  });
  async function run(
    path: string,
    files: Record<string, string>,
    base: { code: number; report: string },
    head: { code: number; report: string },
  ) {
    const workspace = fakeWorkspace();
    workspace.exec.mockResolvedValueOnce(exit(base.code)).mockResolvedValueOnce(exit(head.code));
    workspace.readFile
      .mockResolvedValueOnce(encode(base.report))
      .mockResolvedValueOnce(encode(head.report));
    return createFailToPassEvaluator().evaluate(
      gateContext(spec, {
        workspace,
        change: { ...fakeChange, files: [added(path)] },
        reader: reader(files),
      }),
    );
  }

  it("VFR-03: pytest, the test imports a function the change adds", async () => {
    const outcome = await run(
      "test_calc.py",
      { "test_calc.py": "from calc import mul\n\ndef test_mul():\n    assert mul(2, 3) == 6\n" },
      {
        code: 2,
        report:
          '<testsuites name="pytest tests"><testsuite name="pytest" errors="1" failures="0" tests="1">' +
          '<testcase classname="" name="test_calc" time="0.000"><error message="collection failure">' +
          "ImportError: cannot import name 'mul' from 'calc'</error></testcase></testsuite></testsuites>",
      },
      {
        code: 0,
        report:
          '<testsuites name="pytest tests"><testsuite name="pytest" errors="0" failures="0" tests="1">' +
          '<testcase classname="test_calc" name="test_mul" time="0.000"/></testsuite></testsuites>',
      },
    );
    // Got: { result: "error", summary: "Base test run did not establish a test regression" }.
    expect(outcome).toMatchObject({ result: "pass" });
  });

  it("VFR-03: Vitest, the test imports a module the change adds", async () => {
    const outcome = await run(
      "mul.test.js",
      {
        "mul.test.js": "import { mul } from './mul.js';\n",
        "package.json": JSON.stringify({ devDependencies: { vitest: "5.1.1" } }),
      },
      {
        code: 1,
        report:
          '<testsuites name="vitest tests" tests="1" failures="1" errors="0">' +
          '<testsuite name="mul.test.js" tests="1" failures="1" errors="0" skipped="0">' +
          '<testcase classname="mul.test.js" name="mul.test.js" time="0">' +
          '<failure message="Cannot find module &apos;./mul.js&apos;" type="Error"/></testcase>' +
          "</testsuite></testsuites>",
      },
      {
        code: 0,
        report:
          '<testsuites name="vitest tests" tests="1" failures="0" errors="0">' +
          '<testsuite name="mul.test.js" tests="1" failures="0" errors="0" skipped="0">' +
          '<testcase classname="mul.test.js" name="mul" time="0.0005"/></testsuite></testsuites>',
      },
    );
    // Got: { result: "fail", summary: "Changed tests did not pass on head" }: the gate waits
    // for the file-level entry "mul.test.js / mul.test.js" to pass, and head never reports one.
    expect(outcome).toMatchObject({ result: "pass" });
  });

  // Go names the failed build after the package under test, or after its external `_test` package.
  it.each(["calc", "calc_test"])(
    "VFR-03: Go, a test in package %s calls a function the change adds",
    async (name) => {
      const pkg = "example.test/calc";
      const build = `example.test/${name} [${pkg}.test]`;
      const lines = (events: object[]) => events.map((event) => JSON.stringify(event)).join("\n");
      const outcome = await run(
        "calc_test.go",
        {
          "calc_test.go": `package ${name}\n\nimport "testing"\n\nfunc TestMul(t *testing.T) {}\n`,
        },
        {
          code: 1,
          report: lines([
            {
              ImportPath: build,
              Action: "build-output",
              Output: "undefined: Mul\n",
            },
            { ImportPath: build, Action: "build-fail" },
            { Action: "start", Package: pkg },
            { Action: "fail", Package: pkg, Elapsed: 0, FailedBuild: build },
          ]),
        },
        {
          code: 0,
          report: lines([
            { Action: "run", Package: pkg, Test: "TestMul" },
            { Action: "pass", Package: pkg, Test: "TestMul", Elapsed: 0 },
            { Action: "pass", Package: pkg, Elapsed: 0.2 },
          ]),
        },
      );
      // Got: { result: "inconclusive", summary: "Base test run had no executed tests" }.
      expect(outcome).toMatchObject({ result: "pass" });
    },
  );
});

describe("VFR-04: the default verifier box has no resource limits", () => {
  it("VFR-04: a runner without `resources` still gets a memory limit", async () => {
    const fixture = await twoCommits();
    const sandboxes = fakeSandboxes();
    const signal = new AbortController().signal;
    const workspace = await createVerifierProvider({
      evidence: evidenceRecorder().evidence,
      sandboxProvider: sandboxes.provider,
      namePrefix: "sf-p1-f2-verifier",
    })(fixture.change, { signal });
    try {
      await workspace.exec("head", { argv: ["true"] }, signal);
      const [spec] = sandboxes.specs;
      expect(spec?.network).toEqual({ mode: "deny-all" }); // holds today
      // Got: undefined. `docker inspect` on the real box: Memory=0, PidsLimit=<nil>, user root.
      expect(spec?.resources?.memoryMiB ?? 0).toBeGreaterThan(0);
    } finally {
      await workspace.dispose();
      await fixture.dispose();
    }
  });
});

describe("VFR-05: secret_scan errors on a changed file that is not UTF-8", () => {
  it("VFR-05: a modified Latin-1 file is scanned, not reported as a broken gate", async () => {
    const file: ChangeFile = {
      path: "docs/notes.txt",
      status: "modified",
      added: 1,
      removed: 0,
      binary: false,
    };
    const latin1 = Uint8Array.from([0x63, 0x61, 0x66, 0xe9, 0x0a, 0x6e, 0x65, 0x77, 0x0a]); // "café\nnew\n"
    const workspace = fakeWorkspace();
    workspace.readFile.mockResolvedValue(encode("[]"));
    const outcome = await secretScanEvaluator.evaluate(
      gateContext(
        { kind: "builtin.secret_scan", enforcement: "hard_mandatory" },
        {
          workspace,
          change: { ...fakeChange, files: [file] },
          reader: {
            async patch() {
              return "diff --git a/docs/notes.txt b/docs/notes.txt\n--- a/docs/notes.txt\n+++ b/docs/notes.txt\n@@ -1 +1,2 @@\n caf�\n+new\n";
            },
            async readFile() {
              return latin1;
            },
          },
        },
      ),
    );
    // Got: { result: "error", summary: "Verifier operation failed" }.
    expect(outcome).toMatchObject({ result: "pass" });
  });
});
