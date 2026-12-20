import type { ChangeFile, ExecResult } from "@agentrail/gates";
import { describe, expect, it, vi } from "vitest";
import {
  createCommandEvaluator,
  createFailToPassEvaluator,
  type ExecutionWorkspace,
  secretScanEvaluator,
} from "../src/index.ts";
import { addedLineNumbers } from "../src/secret-scan.ts";
import { decode, encode, evidenceRecorder, fakeChange, gateContext, reader } from "./harness.ts";

const exit = (code = 0): ExecResult => ({
  code,
  reason: "exit",
  stdout: "out",
  stderr: "err",
  durationMs: 12,
});
const testFile = {
  path: "test_fix.py",
  status: "modified",
  added: 2,
  removed: 1,
  binary: false,
} as const;

function fakeWorkspace() {
  const workspace = {
    verifyCommands: { test: "printf 'ok'" },
    exec: vi.fn<ExecutionWorkspace["exec"]>(async () => exit()),
    readFile: vi.fn<ExecutionWorkspace["readFile"]>(async () => null),
    writeFile: vi.fn<NonNullable<ExecutionWorkspace["writeFile"]>>(async () => {}),
    installScanner: vi.fn(async () => {}),
    reset: vi.fn<NonNullable<ExecutionWorkspace["reset"]>>(async () => {}),
    async dispose() {},
  };
  return workspace;
}

const testReport = (status: string) =>
  encode(`<testsuite><testcase classname="suite" name="example">${status}</testcase></testsuite>`);

describe("command gate", () => {
  it("renders CEL from the runner, runs in head and links both logs", async () => {
    const workspace = fakeWorkspace();
    const { evidence, stored } = evidenceRecorder();
    const outcome = await createCommandEvaluator().evaluate(
      gateContext(
        {
          kind: "command",
          enforcement: "hard_mandatory",
          run: "{{ runner.verify_commands.test }} && echo {{ 2 + 3 }}",
        },
        { workspace, evidence },
      ),
    );
    expect(outcome.result).toBe("pass");
    expect(outcome.reproduce).toBe("printf 'ok' && echo 5");
    expect(workspace.exec.mock.calls[0]?.[0]).toBe("head");
    expect(stored.map((entry) => entry.content)).toEqual(["out", "err"]);
    expect(outcome.evidence?.length).toBe(2);
  });

  it("fails on a timeout", async () => {
    const workspace = fakeWorkspace();
    workspace.exec.mockResolvedValueOnce({ ...exit(), code: null, reason: "timeout" });
    const outcome = await createCommandEvaluator().evaluate(
      gateContext(
        { kind: "command", enforcement: "hard_mandatory", run: "sleep 42" },
        { workspace },
      ),
    );
    expect(outcome.result).toBe("fail");
    expect(outcome.reproduce).toBe("sleep 42");
  });

  it("doesn't cut a gate short when its timeout is longer than a timer can hold", async () => {
    const workspace = fakeWorkspace();
    let aborted: boolean | undefined;
    workspace.exec.mockImplementationOnce(async (_rev, _command, signal) => {
      await new Promise((resolve) => setTimeout(resolve, 30));
      aborted = signal?.aborted;
      return exit();
    });
    const ctx = gateContext(
      { kind: "command", enforcement: "hard_mandatory", run: "sleep 1" },
      { workspace },
    );
    const outcome = await createCommandEvaluator().evaluate({
      ...ctx,
      gate: { ...ctx.gate, timeoutMs: 30 * 24 * 60 * 60 * 1000 },
    });
    expect(aborted).toBe(false);
    expect(outcome.result).toBe("pass");
  });
});

describe("fail-to-pass gate", () => {
  const spec = { kind: "builtin.fail_to_pass", enforcement: "hard_mandatory" } as const;
  const common = {
    change: { ...fakeChange, files: [testFile] },
    reader: reader({ [testFile.path]: "test contents" }),
  };

  it("reports when the workspace lacks writeFile", async () => {
    const { writeFile: _writeFile, ...workspace } = fakeWorkspace();
    const outcome = await createFailToPassEvaluator().evaluate(
      gateContext(spec, { ...common, workspace }),
    );
    expect(outcome).toMatchObject({
      result: "error",
      summary: "Fail-to-pass needs a verifier workspace with writeFile",
    });
  });

  it("projects only changed tests onto base and flags a recovery after one head rerun", async () => {
    const workspace = fakeWorkspace();
    workspace.exec
      .mockResolvedValueOnce(exit(1))
      .mockResolvedValueOnce(exit(1))
      .mockImplementationOnce(async () => {
        expect(workspace.reset).toHaveBeenCalledWith("head");
        return exit();
      });
    workspace.readFile
      .mockResolvedValueOnce(testReport("<failure/>"))
      .mockResolvedValueOnce(testReport("<failure/>"))
      .mockResolvedValueOnce(testReport(""));
    const outcome = await createFailToPassEvaluator().evaluate(
      gateContext(spec, { ...common, workspace }),
    );
    expect(outcome.result).toBe("pass");
    expect(outcome.flaky).toBe(true);
    expect(outcome.findings?.map((entry) => entry.test)).toEqual([
      "suite / example",
      "suite / example",
    ]);
    expect(workspace.exec.mock.calls.map(([rev]) => rev)).toEqual(["base", "head", "head"]);
    expect(workspace.writeFile.mock.calls[0]).toEqual([
      "base",
      testFile.path,
      encode("test contents"),
    ]);
  });

  it("does not count collection errors as a failing assertion", async () => {
    const workspace = fakeWorkspace();
    workspace.exec.mockResolvedValueOnce(exit(2));
    workspace.readFile.mockResolvedValueOnce(testReport("<error/>"));
    const outcome = await createFailToPassEvaluator().evaluate(
      gateContext(spec, { ...common, workspace }),
    );
    expect(outcome.result).toBe("error");
    expect(workspace.exec.mock.calls.length).toBe(1);
  });

  it("matches a nested pytest collection failure to passing tests in the same file", async () => {
    const workspace = fakeWorkspace();
    const path = "tests/unit/test_fix.py";
    workspace.exec.mockResolvedValueOnce(exit(2)).mockResolvedValueOnce(exit());
    workspace.readFile
      .mockResolvedValueOnce(
        encode(
          '<testsuite><testcase classname="" name="tests.unit.test_fix"><error message="collection failure"/></testcase></testsuite>',
        ),
      )
      .mockResolvedValueOnce(
        encode(
          '<testsuite><testcase classname="tests.unit.test_fix" name="test_fix"/></testsuite>',
        ),
      );
    const outcome = await createFailToPassEvaluator().evaluate(
      gateContext(spec, {
        workspace,
        change: { ...fakeChange, files: [{ ...testFile, path }] },
        reader: reader({ [path]: "from new_module import fix" }),
      }),
    );
    expect(outcome.result).toBe("pass");
  });

  it("fails when the selected tests already pass on base", async () => {
    const workspace = fakeWorkspace();
    workspace.readFile.mockResolvedValue(testReport(""));
    expect(
      await createFailToPassEvaluator().evaluate(gateContext(spec, { ...common, workspace })),
    ).toMatchObject({ result: "fail", summary: "Changed tests already pass on base" });
  });

  it("refuses oversized reports before parsing or storing them", async () => {
    const workspace = fakeWorkspace();
    workspace.readFile.mockResolvedValue(new Uint8Array(4 * 1024 * 1024 + 1));
    const { evidence, stored } = evidenceRecorder();
    expect(
      await createFailToPassEvaluator().evaluate(
        gateContext(spec, { ...common, workspace, evidence }),
      ),
    ).toMatchObject({ result: "error", summary: "Base test report exceeds the 4 MiB limit" });
    expect(stored.some((item) => item.kind === "junit")).toBe(false);
  });

  it("requires the same failing test to actually execute on head", async () => {
    const workspace = fakeWorkspace();
    workspace.exec.mockResolvedValueOnce(exit(1)).mockResolvedValueOnce(exit());
    workspace.readFile
      .mockResolvedValueOnce(testReport("<failure/>"))
      .mockResolvedValueOnce(encode('<testsuite><testcase name="different"/></testsuite>'));
    const outcome = await createFailToPassEvaluator().evaluate(
      gateContext(spec, { ...common, workspace }),
    );
    expect(outcome.result).toBe("fail");
    expect(
      outcome.findings?.some((finding) => finding.message.includes("Expected a passing")),
    ).toBe(true);
  });

  it("is inconclusive when no changed test matches", async () => {
    const workspace = fakeWorkspace();
    const outcome = await createFailToPassEvaluator().evaluate(gateContext(spec, { workspace }));
    expect(outcome.result).toBe("inconclusive");
    expect(workspace.exec).not.toHaveBeenCalled();
  });
});

describe("secret scan", () => {
  it("rejects a scanner location outside the files it scanned", async () => {
    const workspace = fakeWorkspace();
    workspace.exec.mockResolvedValueOnce(exit(3));
    workspace.readFile.mockResolvedValueOnce(encode('[{"path":"other.txt","line":1}]'));
    const file = { ...testFile, status: "added" as const };
    const outcome = await secretScanEvaluator.evaluate(
      gateContext(
        { kind: "builtin.secret_scan", enforcement: "hard_mandatory" },
        {
          workspace,
          change: { ...fakeChange, files: [file] },
          reader: reader({ [file.path]: "test-token-fake" }),
        },
      ),
    );
    expect(outcome).toMatchObject({
      result: "error",
      summary: "Secret scan reported an invalid source location",
    });
  });

  it("handles context, removals and Git-quoted file paths", () => {
    const diff =
      'diff --git "a/caf\\303\\251.py" "b/caf\\303\\251.py"\n' +
      '--- "a/caf\\303\\251.py"\n+++ "b/caf\\303\\251.py"\n' +
      "@@ -2,3 +2,3 @@\n context\n-removed\n+added\n context\n";
    expect(addedLineNumbers(diff, new Set(["café.py"])).get("café.py")).toEqual(new Set([3]));
    expect(() => addedLineNumbers(diff.slice(0, -10), new Set(["café.py"]))).toThrow();
  });

  describe("submodules", () => {
    const lib = { ...testFile, path: "vendor/lib", status: "added" as const, added: 1, removed: 0 };
    const added =
      "diff --git a/vendor/lib b/vendor/lib\nnew file mode 160000\nindex 0000000..1111111\n" +
      "--- /dev/null\n+++ b/vendor/lib\n@@ -0,0 +1 @@\n+Subproject commit 1111111\n";
    const bumped =
      "diff --git a/vendor/lib b/vendor/lib\nindex 1111111..2222222 160000\n" +
      "--- a/vendor/lib\n+++ b/vendor/lib\n@@ -1 +1 @@\n-Subproject commit 1111111\n+Subproject commit 2222222\n";
    const run = async (files: ChangeFile[], contents: Record<string, string>, patch: string) => {
      const workspace = fakeWorkspace();
      workspace.exec.mockResolvedValueOnce(exit(0));
      workspace.readFile.mockResolvedValueOnce(encode("[]"));
      const outcome = await secretScanEvaluator.evaluate(
        gateContext(
          { kind: "builtin.secret_scan", enforcement: "hard_mandatory" },
          { workspace, change: { ...fakeChange, files }, reader: reader(contents, patch) },
        ),
      );
      const scanned = workspace.writeFile.mock.calls
        .map((call) => call[1])
        .filter((path) => path.startsWith("input/"));
      return { outcome, scanned };
    };

    it("skips an added or updated submodule and scans the rest", async () => {
      const modules = { ...testFile, path: ".gitmodules", status: "added" as const };
      const one = await run([modules, lib], { ".gitmodules": "[submodule]\n" }, added);
      expect(one.outcome.result).toBe("pass");
      expect(one.scanned).toEqual(["input/.gitmodules"]);

      const two = await run([{ ...lib, status: "modified", removed: 1 }], {}, bumped);
      expect(two.outcome).toMatchObject({ result: "pass", summary: "No added content to scan" });
    });

    it("still refuses a file it cannot read, whatever the file's text says", async () => {
      const text = "diff --git a/vendor/lib b/vendor/lib\nnew file mode 100644\n";
      const patch = `${text}--- /dev/null\n+++ b/vendor/lib\n@@ -0,0 +1 @@\n+new file mode 160000\n`;
      expect((await run([lib], {}, patch)).outcome).toMatchObject({
        result: "error",
        summary: "Secret scan could not read an added or modified file at head",
      });
    });
  });

  it("masks all other lines and stores locations without scanner payload fields", async () => {
    const workspace = fakeWorkspace();
    workspace.exec.mockResolvedValueOnce(exit(3));
    workspace.readFile.mockResolvedValueOnce(
      encode('[{"path":"notes.txt","line":2,"secret":"test-token-fake"}]'),
    );
    const { evidence, stored } = evidenceRecorder();
    const outcome = await secretScanEvaluator.evaluate(
      gateContext(
        { kind: "builtin.secret_scan", enforcement: "hard_mandatory" },
        {
          workspace,
          evidence,
          change: {
            ...fakeChange,
            files: [{ ...testFile, path: "notes.txt", added: 1, removed: 0 }],
          },
          reader: reader(
            { "notes.txt": "unchanged\nadded\nlast\n" },
            "diff --git a/notes.txt b/notes.txt\n--- a/notes.txt\n+++ b/notes.txt\n@@ -1,2 +1,3 @@\n unchanged\n+added\n last\n",
          ),
        },
      ),
    );
    expect(workspace.writeFile.mock.calls[0]).toEqual([
      "head",
      "input/notes.txt",
      encode("\nadded\n\n"),
    ]);
    expect(outcome.result).toBe("fail");
    expect(outcome.findings?.[0]).toMatchObject({ path: "notes.txt", line: 2 });
    expect(stored.some((entry) => decode(entry.content).includes("test-token-fake"))).toBe(false);
  });
});
