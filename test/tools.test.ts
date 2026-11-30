import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { isInside, readFile, searchCode, safeResolve, safeResolveReal } from "../src/tools.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("search_code finds a known symbol with file:line and context", async () => {
  const out = await searchCode({ query: "stop_reason", k: 2, path_glob: "src/" }, root);
  assert.match(out, /src\/agent\.ts:\d+/);
  assert.match(out, /match\(es\)/);
});

test("search_code reports no matches cleanly", async () => {
  const out = await searchCode({ query: "zz_definitely_not_present_zz" + "" }, path.join(root, "src"));
  assert.match(out, /No matches/);
});

test("read_file returns numbered lines and respects ranges", async () => {
  const out = await readFile({ path: "src/index.ts", start: 1, end: 3 }, root);
  assert.match(out, /lines 1-3 of \d+/);
  assert.match(out, /^1  import/m);
});

test("read_file refuses paths outside the repo root", async () => {
  const out = await readFile({ path: "../../etc/passwd" }, root);
  assert.match(out, /outside the repository root/);
  assert.throws(() => safeResolve(root, "/etc/passwd"));
});

test("names that merely start with two dots are inside the root", async (t) => {
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), "cqa-dots-"));
  t.after(() => fs.rm(repo, { recursive: true, force: true }));
  await fs.mkdir(path.join(repo, "..cache"));
  await fs.writeFile(path.join(repo, "..cache", "a.txt"), "cached");
  await fs.writeFile(path.join(repo, "...notes"), "notes");
  assert.match(await readFile({ path: "..cache/a.txt" }, repo), /^\.\.cache\/a\.txt \(lines 1-1 of 1\)/);
  assert.match(await readFile({ path: "...notes" }, repo), /^\.\.\.notes \(lines/);
  // Real escapes are still refused.
  assert.equal(isInside(repo, path.join(repo, "..cache")), true);
  assert.equal(isInside(repo, path.dirname(repo)), false);
  assert.equal(isInside(repo, path.join(repo, "..", "sibling")), false);
  assert.equal(isInside(repo, repo), true);
  assert.match(await readFile({ path: "../x" }, repo), /outside the repository root/);
});

test("read_file refuses a symlink inside the repo that points outside it", async (t) => {
  // A repo whose file is a symlink to something outside the repo (a cloned repo could ship one).
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "cqa-link-"));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const repo = path.join(base, "repo");
  await fs.mkdir(repo);
  await fs.writeFile(path.join(base, "secret.txt"), "top secret");
  await fs.writeFile(path.join(repo, "ok.txt"), "fine");
  try {
    await fs.symlink(path.join(base, "secret.txt"), path.join(repo, "leak.txt"), "file");
  } catch (e) {
    // Windows without Developer Mode can't create symlinks; nothing to test there.
    if ((e as NodeJS.ErrnoException).code === "EPERM") return t.skip("symlinks not permitted here");
    throw e;
  }
  assert.match(await readFile({ path: "leak.txt" }, repo), /outside the repository root/);
  assert.match(await readFile({ path: "ok.txt" }, repo), /^ok\.txt \(lines 1-1 of 1\)/);
  await assert.rejects(safeResolveReal(repo, "leak.txt"), /outside the repository root/);
});

test("read_file refuses symlink loops and dangling links instead of reading unchecked", async (t) => {
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), "cqa-loop-"));
  t.after(() => fs.rm(repo, { recursive: true, force: true }));
  try {
    // a -> b -> a: realpath fails with ELOOP. dangling -> (nothing): realpath fails with ENOENT.
    await fs.symlink(path.join(repo, "b"), path.join(repo, "a"), "file");
    await fs.symlink(path.join(repo, "a"), path.join(repo, "b"), "file");
    await fs.symlink(path.join(repo, "missing-target"), path.join(repo, "dangling"), "file");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EPERM") return t.skip("symlinks not permitted here");
    throw e;
  }
  assert.match(await readFile({ path: "a" }, repo), /^Error: Path "a" could not be checked \(ELOOP\)/);
  assert.match(await readFile({ path: "dangling" }, repo), /^Error: Path "dangling" is a link to something that doesn't exist/);
  // A plain missing file is still just "could not read".
  assert.match(await readFile({ path: "nope.txt" }, repo), /^Error: could not read "nope\.txt"/);
});

test("read_file refuses a directory link that leads outside the repo", async (t) => {
  // "junction" needs no special rights on Windows and is a plain directory symlink elsewhere.
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "cqa-dirlink-"));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const repo = path.join(base, "repo");
  const outside = path.join(base, "outside");
  await fs.mkdir(repo);
  await fs.mkdir(outside);
  await fs.writeFile(path.join(outside, "secret.txt"), "top secret");
  await fs.symlink(outside, path.join(repo, "linked"), "junction");
  assert.match(await readFile({ path: "linked/secret.txt" }, repo), /outside the repository root/);
});

test("read_file labels a path through an in-repo link with the path asked for", async (t) => {
  // docs -> documentation, both inside the repo: allowed, and the label keeps the name the
  // model used (not the real path), so its follow-up calls line up with what it saw.
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), "cqa-label-"));
  t.after(() => fs.rm(repo, { recursive: true, force: true }));
  await fs.mkdir(path.join(repo, "documentation"));
  await fs.writeFile(path.join(repo, "documentation", "guide.md"), "# Guide\nline two\n");
  await fs.symlink(path.join(repo, "documentation"), path.join(repo, "docs"), "junction");
  const out = await readFile({ path: "docs/guide.md" }, repo);
  assert.match(out, /^docs\/guide\.md \(lines 1-3 of 3\)\n1  # Guide\n2  line two/);
  assert.equal(await safeResolveReal(repo, "docs/guide.md"), path.join(await fs.realpath(repo), "documentation", "guide.md"));
});

test("read_file refuses to read when the repository root itself can't be resolved", async (t) => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "cqa-gone-"));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const gone = path.join(base, "deleted-repo");
  assert.match(
    await readFile({ path: "README.md" }, gone),
    /^Error: The repository root could not be checked \(ENOENT\); open the codebase again\./,
  );
  await assert.rejects(safeResolveReal(gone, "README.md"), /repository root could not be checked/);
});

test("read_file refuses files over the size cap, and anything that isn't a regular file", async (t) => {
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), "cqa-big-"));
  t.after(() => fs.rm(repo, { recursive: true, force: true }));
  await fs.writeFile(path.join(repo, "huge.txt"), Buffer.alloc(10 * 1024 * 1024 + 1, "a"));
  await fs.writeFile(path.join(repo, "edge.txt"), Buffer.alloc(10 * 1024 * 1024, "a")); // exactly at the cap
  await fs.mkdir(path.join(repo, "folder"));
  assert.match(await readFile({ path: "huge.txt" }, repo), /^Error: "huge\.txt" is 10\.0 MB; read_file reads files up to 10 MB\. Use search_code/);
  assert.match(await readFile({ path: "edge.txt" }, repo), /^edge\.txt \(lines 1-1 of 1\)/);
  // A folder: "not a regular file" where it can be opened (POSIX), "could not read" where it can't (Windows).
  assert.match(await readFile({ path: "folder" }, repo), /^Error: ("folder" is not a regular file|could not read "folder")/);
});

test("read_file refuses a named pipe at once instead of hanging", { skip: process.platform === "win32" && "no FIFOs on Windows" }, async (t) => {
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), "cqa-fifo-"));
  t.after(() => fs.rm(repo, { recursive: true, force: true }));
  // mkfifo comes with every POSIX system; Node has no API for it.
  execFileSync("mkfifo", [path.join(repo, "pipe")]);
  // Without a writer, a blocking open would never return; the test would time out.
  assert.match(await readFile({ path: "pipe" }, repo), /^Error: "pipe" is not a regular file/);
});
