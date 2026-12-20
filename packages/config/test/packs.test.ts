import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { addPack, verifyPacks } from "../src/index.ts";
import { transaction } from "../src/transaction.ts";

let repo: string;
const sha256 = createHash("sha256").update("content").digest("hex");
const file = { path: "skills/demo.md", sha256, content: "content" };
const pack = (files: unknown[]) => ({ name: "demo", version: "1", files });
const accept = async () => {};
const add = (files: unknown[]) => {
  const input = join(repo, "input.json");
  writeFileSync(input, JSON.stringify(pack(files)));
  return addPack(repo, input, accept);
};
beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), "sf-p3-25-"));
});
afterEach(() => rmSync(repo, { recursive: true, force: true }));
it("rejects traversal, absolute paths, target collisions, unknown targets and wrong hashes", async () => {
  for (const path of [
    "../foo",
    "/skills/demo",
    "skills/../demo",
    "skills/escape\\demo",
    "other/nope",
    "skills/DEMO.md",
  ]) {
    expect((await add([file, { ...file, path }])).ok).toBe(false);
  }
  expect((await add([{ ...file, sha256: "0".repeat(64) }])).ok).toBe(false);
  expect(existsSync(join(repo, ".factory"))).toBe(false);
});
it("rejects symlinks at the target root and under it on install and verify", async () => {
  expect((await add([file])).ok).toBe(true);
  const skills = join(repo, ".factory/skills");
  rmSync(skills, { recursive: true });
  symlinkSync(repo, skills);
  expect((await verifyPacks(repo)).ok).toBe(false);
  expect((await add([file])).ok).toBe(false);
  expect(existsSync(join(repo, "demo.md"))).toBe(false);
  rmSync(join(repo, ".factory"), { recursive: true });
  symlinkSync(repo, join(repo, ".factory"));
  expect((await add([file])).ok).toBe(false);
});
it("detects altered lock metadata and file pins", async () => {
  expect((await add([file])).ok).toBe(true);
  const path = join(repo, ".factory/factory.lock"),
    lock = JSON.parse(readFileSync(path, "utf8"));
  lock.packs[0].version = "2";
  writeFileSync(path, JSON.stringify(lock));
  expect(await verifyPacks(repo)).toMatchObject({
    ok: false,
    error: expect.stringContaining("integrity"),
  });
});
it("restores the prior tree when publication fails", async () => {
  mkdirSync(join(repo, ".factory"));
  writeFileSync(join(repo, ".factory/keep"), "before");
  await expect(
    transaction(repo, async (stage) => {
      rmSync(stage, { recursive: true });
      return { value: 1, changed: true };
    }),
  ).rejects.toThrow();
  expect(readFileSync(join(repo, ".factory/keep"), "utf8")).toBe("before");
});
it("reads a gzipped tar archive without extracting members to disk", async () => {
  const src = join(repo, "src");
  mkdirSync(join(src, "skills"), { recursive: true });
  writeFileSync(join(src, "skills/demo.md"), "content");
  writeFileSync(join(src, "pack.json"), JSON.stringify(pack([{ path: file.path, sha256 }])));
  const path = join(repo, "pack.tgz");
  execFileSync("tar", ["-czf", path, "-C", src, "pack.json", "skills"]);
  const installed = await addPack(repo, path, accept);
  expect(installed.ok, JSON.stringify(installed)).toBe(true);
  expect((await verifyPacks(repo)).ok).toBe(true);
});
it("installs an HTTP bundle from a local fixture", async () => {
  const server = createServer((_req, res) => res.end(JSON.stringify(pack([file]))));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("expected port");
    const result = await addPack(repo, `http://127.0.0.1:${addr.port}/pack.json`, accept);
    expect(result.ok, JSON.stringify(result)).toBe(true);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it("keeps an edit made while the proposed tree is being validated", async () => {
  const dir = join(repo, ".factory");
  mkdirSync(dir);
  const path = join(dir, "note");
  writeFileSync(path, "initial");
  await expect(
    transaction(repo, async (stage) => {
      writeFileSync(join(stage, "note"), "proposed");
      writeFileSync(path, "editor correction");
      return { value: 1, changed: true };
    }),
  ).rejects.toThrow("changed during validation");
  expect(readFileSync(path, "utf8")).toBe("editor correction");
});

it("recovers a previous tree after a writer exits between renames", async () => {
  const guard = join(repo, ".factory-write-lock");
  mkdirSync(join(guard, "previous"), { recursive: true });
  writeFileSync(join(guard, "previous", "keep"), "original");
  const child = execFileSync(
    process.execPath,
    ["-e", "process.stdout.write(String(process.pid))"],
    { encoding: "utf8" },
  );
  writeFileSync(join(guard, `owner-${child}-00000000-0000-4000-8000-000000000001`), "");
  expect((await add([file])).ok).toBe(true);
  expect(readFileSync(join(repo, ".factory/keep"), "utf8")).toBe("original");
  expect(existsSync(guard)).toBe(false);
});

it("removes files a new pack version dropped or renamed, but keeps edited ones", async () => {
  const at = (path: string) => join(repo, ".factory", path);
  const named = (name: string) => ({ ...file, path: `skills/${name}.md` });
  expect((await add([file, named("old"), named("edited")])).ok).toBe(true);
  writeFileSync(at("skills/edited.md"), "my change");
  const input = join(repo, "input.json");
  writeFileSync(input, JSON.stringify({ ...pack([file, named("new")]), version: "2" }));
  expect((await addPack(repo, input, accept)).ok).toBe(true);
  expect(readdirSync(at("skills")).sort()).toEqual(["demo.md", "edited.md", "new.md"]);
  expect(readFileSync(at("skills/edited.md"), "utf8")).toBe("my change");
  expect((await verifyPacks(repo)).ok).toBe(true);
});

it("installs independently locked packs and rejects replacement at the same version", async () => {
  const paths = ["one", "two"].map((name) => {
    const path = join(repo, `${name}.json`);
    writeFileSync(path, JSON.stringify({ ...pack([{ ...file, path: `skills/${name}` }]), name }));
    return path;
  });
  for (const path of paths) expect((await addPack(repo, path, accept, true)).ok).toBe(true);
  for (const path of paths) expect((await addPack(repo, path, accept)).ok).toBe(true);
  expect((await verifyPacks(repo)).ok).toBe(true);
  const first = paths[0] as string;
  writeFileSync(first, JSON.stringify({ ...pack([file]), name: "one" }));
  expect(await addPack(repo, first, accept)).toMatchObject({
    ok: false,
    error: expect.stringContaining("locked version"),
  });
  expect((await verifyPacks(repo)).ok).toBe(true);
});
