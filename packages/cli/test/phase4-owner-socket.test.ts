import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runPhase4OwnerCommand } from "../src/phase4/index.ts";
// Imported here too, so the command's own lazy import of it is already loaded when a test runs.
import { ownerSocketPath } from "../src/team-client.ts";
import { cleanup, staleSocket, stateDir } from "./owner-socket.ts";

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  cleanup(dirs);
});

/** Runs `factory autonomy status` against `dir`, as `bin.ts` does, and collects what it prints. */
async function status(dir: string, ...flags: string[]) {
  let stdout = "";
  let stderr = "";
  vi.spyOn(process.stdout, "write").mockImplementation((text) => {
    stdout += String(text);
    return true;
  });
  vi.spyOn(process.stderr, "write").mockImplementation((text) => {
    stderr += String(text);
    return true;
  });
  const code = await runPhase4OwnerCommand(["autonomy", "status", "--state-dir", dir, ...flags]);
  vi.restoreAllMocks();
  return { code, stdout, stderr };
}

describe("Phase 4 commands when factory up isn't there to answer", () => {
  it("says factory up isn't running when there is no socket", async () => {
    const dir = stateDir();
    dirs.push(dir);
    const socket = ownerSocketPath(process.cwd(), dir);
    const said = `factory up isn't running here: there is no owner socket at ${socket}. Start \`factory up\` (with --state-dir if it keeps its state elsewhere), or pass the --state-dir it uses.`;

    const out = await status(dir);
    expect(out).toEqual({ code: 1, stdout: "", stderr: `${said}\n` });

    const json = await status(dir, "--json");
    expect(json.code).toBe(1);
    expect(JSON.parse(json.stdout)).toEqual({ ok: false, error: said });
  });

  // Windows reports a path under a file as missing (ENOENT), not as ENOTDIR.
  it.skipIf(process.platform === "win32")(
    "keeps any other file-system error as it is",
    async () => {
      const dir = stateDir();
      dirs.push(dir);
      const file = join(dir, "not-a-directory");
      writeFileSync(file, "");
      const out = await status(file);
      expect(out.code).toBe(1);
      expect(out.stderr).toMatch(/^ENOTDIR/);
    },
  );

  // Windows has no Unix sockets to leave behind.
  it.skipIf(process.platform === "win32")(
    "says factory up stopped when the socket is left over and nothing listens",
    async () => {
      const dir = await staleSocket();
      dirs.push(dir);
      const out = await status(dir);
      expect(out.code).toBe(1);
      expect(out.stderr).toMatch(
        /^factory up isn't running here: nothing answers on .*owner\.sock \(the socket is left over/,
      );
    },
  );
});
