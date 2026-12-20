import { readFileSync, rmSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { gunzipSync } from "node:zlib";
import { parse } from "yaml";
import { targetDocument } from "./documents.ts";
import {
  checkPins,
  digest,
  installPath,
  integrity,
  type LockedPack,
  manifest,
  readInside,
  readLock,
  record,
} from "./lock.ts";
import { tarFiles } from "./tar.ts";
import { attempt, put, regular, stat, transaction, type Validator } from "./transaction.ts";

const MAX = 32 * 1024 * 1024;
const REMOTE_PACK_URL = /^https?:\/\//i;
async function sourceFiles(source: string) {
  let raw: unknown;
  let external: ((path: string) => Buffer | undefined) | undefined;
  const remote = REMOTE_PACK_URL.test(source);
  if (!remote && regular(source).isDirectory()) {
    const filename = ["pack.yaml", "pack.json", "pack.yml"].find((name) =>
      stat(join(source, name)),
    );
    if (!filename) throw new Error("Missing pack.yaml or pack.json");
    raw = parse(readInside(source, filename).toString());
    external = (path) => readInside(source, path);
  } else {
    let bytes: Buffer;
    if (remote) {
      const url = new URL(source);
      if (url.protocol === "http:" && !["127.0.0.1", "[::1]", "localhost"].includes(url.hostname))
        throw new Error("Remote pack URLs must use HTTPS");
      if (url.username || url.password || url.search || url.hash)
        throw new Error("Pack URL must not contain credentials, a query or a fragment");
      const response = await fetch(url, { redirect: "error" });
      if (!response.ok || !response.body)
        throw new Error(`Pack download failed: HTTP ${response.status}`);
      const chunks: Uint8Array[] = [];
      let size = 0;
      for await (const chunk of response.body) {
        size += chunk.byteLength;
        if (size > MAX) throw new Error("Pack exceeds size limit");
        chunks.push(chunk);
      }
      bytes = Buffer.concat(chunks);
    } else {
      if (regular(source).size > MAX) throw new Error("Pack exceeds size limit");
      bytes = readFileSync(source);
    }
    if (bytes[0] === 0x1f && bytes[1] === 0x8b) bytes = gunzipSync(bytes, { maxOutputLength: MAX });
    if (/\.(tar|tgz|tar\.gz)$/.test(source)) {
      const files = await tarFiles(bytes);
      const header = files.get("pack.yaml") ?? files.get("pack.json") ?? files.get("pack.yml");
      if (!header) throw new Error("Missing archive manifest");
      raw = parse(header.toString());
      external = (path) => files.get(path);
    } else raw = parse(bytes.toString());
  }
  const m = manifest(raw);
  if (!record(raw) || !Array.isArray(raw.files)) throw new Error("Missing pack files");
  const files = new Map<string, Buffer>();
  for (const f of raw.files) {
    const path = installPath(f.path);
    const bytes = typeof f.content === "string" ? Buffer.from(f.content) : external?.(f.path);
    if (!bytes || digest(bytes) !== f.sha256.replace(/^sha256:/, ""))
      throw new Error(`Missing content or digest mismatch: ${path}`);
    if (!path.startsWith("skills/")) {
      const target = targetDocument(parse(bytes.toString()));
      if (target.split("/")[0] !== path.split("/")[0]) throw new Error(`Kind mismatch: ${path}`);
    }
    files.set(path, bytes);
  }
  return { m, files };
}
export function addPack(repo: string, source: string, validateTree: Validator, lockOnly = false) {
  return attempt(async () => {
    const { m, files } = await sourceFiles(source);
    return transaction(repo, async (stage) => {
      const lock = readLock(stage, false);
      const hash = integrity(m);
      const previous = lock.packs.find((p) => p.name === m.name);
      if (previous?.version === m.version && previous.integrity !== hash)
        throw new Error(`Pack contents changed at the locked version: ${m.name}@${m.version}`);
      const other = lock.packs.filter((p) => p.name !== m.name);
      checkPins(stage, other, true);
      for (const pack of other)
        for (const pin of pack.files) {
          if (m.files.some((f) => f.path.toLowerCase() === pin.path.toLowerCase()))
            throw new Error(`Target owned by ${pack.name}: ${pin.path}`);
        }
      // Files the new version no longer ships. One that was edited since is the user's, so it stays.
      for (const pin of previous?.files ?? [])
        if (
          !files.has(pin.path) &&
          stat(join(stage, pin.path)) &&
          digest(readInside(stage, pin.path)) === pin.sha256
        )
          rmSync(join(stage, pin.path));
      let changed = false;
      for (const [path, bytes] of files)
        if (put(stage, path, bytes).action !== "unchanged") changed = true;
      const pinnedSource = REMOTE_PACK_URL.test(source)
        ? source
        : relative(repo, source).split(sep).join("/") || ".";
      const entry: LockedPack = { ...m, source: pinnedSource, integrity: hash };
      lock.packs = [...other, entry].sort((a, b) => (a.name < b.name ? -1 : 1));
      const lockChange = put(
        stage,
        "factory.lock",
        Buffer.from(`${JSON.stringify(lock, null, 2)}\n`),
      );
      checkPins(stage, [entry]);
      await validateTree(stage);
      return {
        value: entry,
        changed: lockChange.action !== "unchanged" || (changed && !lockOnly),
        lockOnly,
      };
    });
  });
}
