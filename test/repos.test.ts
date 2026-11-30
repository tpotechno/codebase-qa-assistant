import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { GitHubClient } from "../src/github.ts";
import {
  RepoError,
  RepoRegistry,
  defaultCacheDir,
  parseLocation,
  repoPolicyFromEnv,
  execGit,
  type GitRunner,
  type RepoPolicy,
} from "../src/repos.ts";
import { DEV_SHA, HEAD_SHA, NEXT_SHA, fakeGitHub } from "./fixtures/fake-github.ts";

// ---------- parseLocation ----------

test("parseLocation reads GitHub shorthand, branches and URLs", () => {
  assert.deepEqual(parseLocation("acme/widgets"), { kind: "github", owner: "acme", repo: "widgets", ref: undefined });
  assert.deepEqual(parseLocation("acme/widgets@feature/x"), { kind: "github", owner: "acme", repo: "widgets", ref: "feature/x" });
  assert.deepEqual(parseLocation("https://github.com/acme/widgets.git"), { kind: "github", owner: "acme", repo: "widgets", ref: undefined });
  assert.deepEqual(parseLocation("github.com/acme/widgets/tree/dev/"), { kind: "github", owner: "acme", repo: "widgets", ref: "dev" });
});

test("parseLocation treats absolute paths as folders, quoted or not", () => {
  const win = path.win32.isAbsolute;
  assert.deepEqual(parseLocation("C:\\source\\repos\\app", win), { kind: "local", path: "C:\\source\\repos\\app" });
  assert.deepEqual(parseLocation('"C:\\My Repos\\app"', win), { kind: "local", path: "C:\\My Repos\\app" });
  assert.deepEqual(parseLocation("/srv/app", path.posix.isAbsolute), { kind: "local", path: "/srv/app" });
});

test("parseLocation refuses relative paths, odd names and option-like branches", () => {
  for (const bad of ["", "app", "src/app/x", "acme/widgets@-upload-pack=evil", "acme/..", "acme/widgets@a..b", "-x/widgets"]) {
    assert.throws(() => parseLocation(bad, path.posix.isAbsolute), (e) => e instanceof RepoError && e.status === 400, bad);
  }
});

// ---------- policy ----------

test("repoPolicyFromEnv: local folders only where they make sense", () => {
  assert.equal(repoPolicyFromEnv("local", {}).allowLocal, true);
  assert.equal(repoPolicyFromEnv("hosted", {}).allowLocal, false);
  assert.equal(repoPolicyFromEnv("hosted", { REPO_ALLOWED_ROOTS: "/srv/repos" }).allowLocal, true);
  const demo = repoPolicyFromEnv("demo", { REPO_ALLOWED_ROOTS: "/srv/repos" });
  assert.equal(demo.allowLocal, false);
  assert.equal(demo.allowPrivate, false);
  assert.equal(demo.maxRepoMb, 50);
  assert.equal(repoPolicyFromEnv("local", { REPO_ALLOW_GITHUB: "false" }).allowGitHub, false);
  assert.equal(repoPolicyFromEnv("local", { REPO_MAX_MB: "75" }).maxRepoMb, 75);
  assert.throws(() => repoPolicyFromEnv("local", { REPO_MAX_MB: "lots" }), /REPO_MAX_MB/);
});

// ---------- helpers ----------

async function tempDir(t: { after: (fn: () => Promise<void>) => void }, prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

function policy(cacheDir: string, over: Partial<RepoPolicy> = {}): RepoPolicy {
  return {
    allowLocal: true,
    allowedRoots: [],
    allowGitHub: true,
    allowPrivate: true,
    maxRepoMb: 10,
    maxRepoFiles: 1_000,
    cacheMaxMb: 100,
    maxConcurrentClones: 2,
    cloneWaitMs: 2_000,
    maxQueuedClones: 2,
    cloneTimeoutMs: 5_000,
    cacheDir,
    ...over,
  };
}

/**
 * A stand-in for git: "clone" writes a small checkout (plus a .git folder) into the target,
 * "rev-parse" answers with the commit of the branch that was cloned. Records every call.
 */
function fakeGit(opts: { fileBytes?: number; delayMs?: number } = {}) {
  const calls: Array<{ args: string[]; env: NodeJS.ProcessEnv }> = [];
  const shaOf = new Map<string, string>();
  const run: GitRunner = async (args, o) => {
    calls.push({ args, env: o.env });
    if (args.includes("clone")) {
      if (opts.delayMs) await new Promise((r) => setTimeout(r, opts.delayMs));
      const target = args[args.length - 1];
      const branch = args[args.indexOf("--branch") + 1];
      await fs.mkdir(path.join(target, ".git"), { recursive: true });
      await fs.writeFile(path.join(target, "README.md"), "# Widgets\n\nMakes widgets.\n");
      await fs.writeFile(path.join(target, "big.bin"), Buffer.alloc(opts.fileBytes ?? 10));
      shaOf.set(target, branch === "dev" ? DEV_SHA : branch === "next" ? NEXT_SHA : HEAD_SHA);
      return "";
    }
    if (args.includes("rev-parse")) return `${shaOf.get(o.cwd!)}\n`;
    throw new Error(`unexpected git call: ${args.join(" ")}`);
  };
  return { run, calls, clones: () => calls.filter((c) => c.args.includes("clone")).length };
}

const gh = (o: Parameters<typeof fakeGitHub>[0] = {}, token?: string) =>
  new GitHubClient({ token, fetch: fakeGitHub(o).fetch });

// ---------- local folders ----------

test("resolve opens a local folder and confines rootFor to it", async (t) => {
  const base = await tempDir(t, "cqa-local-");
  const repos = new RepoRegistry({ defaultRoot: base, policy: policy(base), github: gh() });
  const info = await repos.resolve(base);
  assert.equal(info.kind, "local");
  assert.ok(info.id);
  assert.equal(await repos.rootFor(info.id!), await fs.realpath(base));
  // Loading the same folder again reuses its id.
  assert.equal((await repos.resolve(base)).id, info.id);
  assert.equal(await repos.rootFor("00000000-0000-4000-8000-000000000000"), undefined);
});

test("resolve refuses missing folders, files, folders outside the allowlist, and folders when off", async (t) => {
  const base = await tempDir(t, "cqa-local-");
  const allowed = path.join(base, "allowed");
  await fs.mkdir(allowed);
  await fs.writeFile(path.join(base, "file.txt"), "x");
  const repos = new RepoRegistry({ defaultRoot: base, policy: policy(base, { allowedRoots: [allowed] }), github: gh() });

  const status = (p: Promise<unknown>) => p.then(() => 0, (e: RepoError) => e.status);
  assert.equal(await status(repos.resolve(path.join(base, "nope"))), 404);
  assert.equal(await status(repos.resolve(path.join(base, "file.txt"))), 400);
  assert.equal(await status(repos.resolve(base)), 403); // the parent of the allowed folder
  assert.equal(await status(repos.resolve(path.join(allowed, ".."))), 403);
  assert.ok((await repos.resolve(allowed)).id);

  const off = new RepoRegistry({ defaultRoot: base, policy: policy(base, { allowLocal: false }), github: gh() });
  assert.equal(await status(off.resolve(allowed)), 403);
});

test("ids expire after their TTL", async (t) => {
  const base = await tempDir(t, "cqa-local-");
  let now = 1_000;
  const repos = new RepoRegistry({ defaultRoot: base, policy: policy(base), github: gh(), idTtlMs: 100, now: () => now });
  const { id } = await repos.resolve(base);
  now += 50;
  assert.ok(await repos.rootFor(id!)); // use refreshes it
  now += 120;
  assert.equal(await repos.rootFor(id!), undefined);
});

// ---------- GitHub ----------

test("resolve clones a GitHub repo defensively, without .git, and reuses the clone", async (t) => {
  const cache = await tempDir(t, "cqa-cache-");
  const git = fakeGit();
  const repos = new RepoRegistry({ defaultRoot: cache, policy: policy(cache), github: gh(), git: git.run });

  const info = await repos.resolve("acme/widgets");
  assert.equal(info.kind, "github");
  assert.equal(info.name, "acme/widgets");
  assert.equal(info.label, "acme/widgets@main");
  assert.equal(info.sha, HEAD_SHA);
  const root = (await repos.rootFor(info.id!))!;
  assert.equal(path.dirname(root), cache);
  assert.match(await fs.readFile(path.join(root, "README.md"), "utf8"), /Widgets/);
  await assert.rejects(fs.stat(path.join(root, ".git")));

  // The clone is shallow, symlink-free, hook-free and https-only, with options ended by "--".
  const { args } = git.calls[0];
  for (const want of ["core.symlinks=false", "protocol.allow=never", "protocol.https.allow=always", "--depth", "--no-tags", "--template="]) {
    assert.ok(args.includes(want), want);
  }
  assert.deepEqual(args.slice(args.indexOf("--branch"), args.indexOf("--branch") + 2), ["--branch", "main"]);
  assert.equal(args[args.indexOf("--") + 1], "https://github.com/acme/widgets.git");

  await repos.resolve("https://github.com/acme/widgets");
  assert.equal(git.clones(), 1);
});

test("the token goes to git as a header in the environment, never in arguments; secrets are dropped", async (t) => {
  const cache = await tempDir(t, "cqa-cache-");
  const git = fakeGit();
  process.env.ANTHROPIC_API_KEY ??= "sk-test-not-real";
  const repos = new RepoRegistry({ defaultRoot: cache, policy: policy(cache), github: gh({}, "ghp_secret"), cloneToken: "ghp_secret", git: git.run });
  await repos.resolve("acme/widgets");

  const { args, env } = git.calls[0];
  assert.ok(!args.join(" ").includes("ghp_secret"));
  assert.equal(env.GIT_CONFIG_KEY_0, "http.https://github.com/.extraheader");
  assert.equal(env.GIT_CONFIG_VALUE_0, `Authorization: Basic ${Buffer.from("x-access-token:ghp_secret").toString("base64")}`);
  assert.equal(env.GIT_TERMINAL_PROMPT, "0");
  // git's own config is ignored: no system file, and the "global" file is an empty one the
  // registry writes in its cache (a real file, so it works on Windows as well as POSIX).
  // HOME and the Windows profile folders pass through, so this is what keeps the machine's
  // credential helpers, aliases and hooks out.
  assert.equal(env.GIT_CONFIG_NOSYSTEM, "1");
  assert.equal(env.GIT_CONFIG_GLOBAL, path.join(cache, ".empty-gitconfig"));
  assert.equal(await fs.readFile(env.GIT_CONFIG_GLOBAL!, "utf8"), "");
  assert.equal(env.ANTHROPIC_API_KEY, undefined);
  assert.equal(env.GITHUB_TOKEN, undefined);
});

test("private, oversized and unknown repos are refused before any download", async (t) => {
  const cache = await tempDir(t, "cqa-cache-");
  const status = (p: Promise<unknown>) => p.then(() => 0, (e: RepoError) => e.status);
  const git = fakeGit();
  const make = (o: Parameters<typeof fakeGitHub>[0], over: Partial<RepoPolicy> = {}) =>
    new RepoRegistry({ defaultRoot: cache, policy: policy(cache, over), github: gh(o), git: git.run });

  assert.equal(await status(make({ privateRepo: true }, { allowPrivate: false }).resolve("acme/widgets")), 403);
  assert.equal(await status(make({ repoSizeKb: 50 * 1024 }).resolve("acme/widgets")), 413);
  assert.equal(await status(make({}).resolve("acme/nothing")), 404);
  assert.equal(await status(make({}).resolve("acme/widgets@no-such-branch")), 404);
  assert.equal(await status(make({}, { allowGitHub: false }).resolve("acme/widgets")), 403);
  assert.equal(git.clones(), 0);
});

test("a checkout over the size cap is deleted and refused", async (t) => {
  const cache = await tempDir(t, "cqa-cache-");
  const git = fakeGit({ fileBytes: 2 * 1024 * 1024 });
  const repos = new RepoRegistry({ defaultRoot: cache, policy: policy(cache, { maxRepoMb: 1 }), github: gh(), git: git.run });
  await assert.rejects(repos.resolve("acme/widgets"), (e: RepoError) => e.status === 413);
  const left = (await fs.readdir(cache)).filter((n) => !n.startsWith(".no-hooks") && n !== ".empty-gitconfig");
  assert.deepEqual(left, []);
});

test("concurrent loads of one repo share a download; another repo waits for the slot", async (t) => {
  const cache = await tempDir(t, "cqa-cache-");
  const git = fakeGit({ delayMs: 30 });
  const repos = new RepoRegistry({ defaultRoot: cache, policy: policy(cache, { maxConcurrentClones: 1 }), github: gh(), git: git.run });
  const [a, b, c] = await Promise.all([
    repos.resolve("acme/widgets"),
    repos.resolve("acme/widgets"),
    repos.resolve("acme/widgets@dev"), // a different commit: queued behind the first download
  ]);
  assert.equal(a.id, b.id);
  assert.equal(c.sha, DEV_SHA);
  assert.equal(git.clones(), 2);
});

test("downloads are refused once the queue is full, or after waiting too long", async (t) => {
  const cache = await tempDir(t, "cqa-cache-");
  // A git that never finishes on its own, so the one slot stays busy.
  const stuck: GitRunner = (args, o) =>
    new Promise((_, reject) => o.signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }))));
  const repos = new RepoRegistry({
    defaultRoot: cache,
    policy: policy(cache, { maxConcurrentClones: 1, maxQueuedClones: 1, cloneWaitMs: 50 }),
    github: gh(),
    git: stuck,
  });
  const status = (p: Promise<unknown>) => p.then(() => 0, (e: RepoError) => e.status);
  const tick = () => new Promise((r) => setTimeout(r, 15));

  void repos.resolve("acme/widgets").catch(() => {}); // main: takes the only slot and keeps it
  await tick();
  const waited = status(repos.resolve("acme/widgets@dev")); // dev: waits (the queue is now full)
  await tick();
  const start = Date.now();
  assert.equal(await status(repos.resolve("acme/widgets@next")), 429); // next: refused at once
  assert.ok(Date.now() - start < 40, "a full queue refuses without waiting");
  assert.equal(await waited, 429); // dev gives up after cloneWaitMs
});

test("the least recently used clone is evicted past the cache cap, and its id stops working", async (t) => {
  const cache = await tempDir(t, "cqa-cache-");
  const git = fakeGit({ fileBytes: 700 * 1024 });
  let now = 1_000;
  const repos = new RepoRegistry({ defaultRoot: cache, policy: policy(cache, { cacheMaxMb: 1 }), github: gh(), git: git.run, now: () => now });
  const main = await repos.resolve("acme/widgets");
  now += 10;
  const dev = await repos.resolve("acme/widgets@dev");
  assert.equal(dev.sha, DEV_SHA);
  assert.equal(await repos.rootFor(main.id!), undefined);
  assert.ok(await repos.rootFor(dev.id!));
});

test("clones from an earlier run are adopted and reused", async (t) => {
  const cache = await tempDir(t, "cqa-cache-");
  const git = fakeGit();
  await new RepoRegistry({ defaultRoot: cache, policy: policy(cache), github: gh(), git: git.run }).resolve("acme/widgets");
  // A new registry (a restart, or the CLI next to the web app) finds the clone on disk.
  const again = new RepoRegistry({ defaultRoot: cache, policy: policy(cache), github: gh(), git: git.run });
  assert.ok((await again.resolve("acme/widgets")).id);
  assert.equal(git.clones(), 1);
});

// ---------- failure paths ----------

/** A GitHub client whose every request answers with this status. */
const failingGitHub = (status: number) =>
  new GitHubClient({ fetch: async () => new Response(JSON.stringify({ message: "nope" }), { status }) });

test("GitHub refusals become messages the person can act on", async (t) => {
  const cache = await tempDir(t, "cqa-cache-");
  const status = (gh: GitHubClient) =>
    new RepoRegistry({ defaultRoot: cache, policy: policy(cache), github: gh, git: fakeGit().run })
      .resolve("acme/widgets")
      .then(() => 0, (e: RepoError) => e.status);
  assert.equal(await status(failingGitHub(403)), 429); // rate limit
  assert.equal(await status(failingGitHub(429)), 429);
  assert.equal(await status(failingGitHub(500)), 502);
});

test("a failed clone is reported, and its temporary folder is removed", async (t) => {
  const cache = await tempDir(t, "cqa-cache-");
  const git: GitRunner = async (args) => {
    // Leave a partial checkout behind, as a real failed clone can.
    const target = args[args.length - 1];
    await fs.mkdir(target, { recursive: true });
    await fs.writeFile(path.join(target, "partial"), "x");
    throw new Error("fatal: Remote branch main not found in upstream origin");
  };
  const repos = new RepoRegistry({ defaultRoot: cache, policy: policy(cache), github: gh(), git });
  await assert.rejects(repos.resolve("acme/widgets"), (e: RepoError) =>
    e.status === 502 && /Could not download acme\/widgets: fatal: Remote branch main not found/.test(e.message));
  assert.deepEqual((await fs.readdir(cache)).filter((n) => n.startsWith(".tmp-")), []);
});

test("the commit actually cloned is reported, even if the branch moved after the API call", async (t) => {
  const cache = await tempDir(t, "cqa-cache-");
  const git: GitRunner = async (args) => {
    if (args.includes("clone")) {
      await fs.mkdir(args[args.length - 1], { recursive: true });
      return "";
    }
    return `${DEV_SHA}\n`; // rev-parse: main has moved on to a newer commit
  };
  const repos = new RepoRegistry({ defaultRoot: cache, policy: policy(cache), github: gh(), git });
  const info = await repos.resolve("acme/widgets");
  assert.equal(info.sha, DEV_SHA);
  assert.match((await repos.rootFor(info.id!))!, new RegExp(`__${DEV_SHA.slice(0, 12)}$`));
});

test("the token is not given to git where private repos are off", async (t) => {
  const cache = await tempDir(t, "cqa-cache-");
  const git = fakeGit();
  const repos = new RepoRegistry({
    defaultRoot: cache,
    policy: policy(cache, { allowPrivate: false }),
    github: gh(),
    cloneToken: "ghp_secret",
    git: git.run,
  });
  await repos.resolve("acme/widgets");
  const { env } = git.calls[0];
  assert.equal(env.GIT_CONFIG_COUNT, undefined);
  assert.ok(!JSON.stringify(env).includes(Buffer.from("x-access-token:ghp_secret").toString("base64")));
});

test("startup removes abandoned downloads but keeps recent ones and anything it didn't create", async (t) => {
  const cache = await tempDir(t, "cqa-cache-");
  const old = path.join(cache, ".tmp-abandoned");
  const recent = path.join(cache, ".tmp-running-elsewhere");
  const foreign = path.join(cache, "someone-elses-folder");
  for (const d of [old, recent, foreign]) await fs.mkdir(d);
  const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60_000);
  await fs.utimes(old, twoHoursAgo, twoHoursAgo);

  await new RepoRegistry({ defaultRoot: cache, policy: policy(cache), github: gh(), git: fakeGit().run }).resolve("acme/widgets");
  const left = await fs.readdir(cache);
  assert.ok(!left.includes(".tmp-abandoned"));
  assert.ok(left.includes(".tmp-running-elsewhere"));
  assert.ok(left.includes("someone-elses-folder"));
});

// ---------- execGit: the real process runner ----------

// Node itself stands in for git, so these run anywhere without git or a network.
const node = execGit(process.execPath);
const run = (script: string, timeoutMs = 10_000) => node(["-e", script], { env: process.env, timeoutMs });

test("execGit returns stdout, and reports the last line of stderr on failure", async () => {
  assert.equal(await run("process.stdout.write('ok')"), "ok");
  await assert.rejects(
    run("console.error('Cloning into x...'); console.error('fatal: repository not found'); process.exit(128)"),
    /^Error: fatal: repository not found$/,
  );
});

test("execGit stops a process that runs too long", async () => {
  await assert.rejects(run("setTimeout(() => {}, 10_000)", 200), /the download took too long/);
});

// ---------- review follow-ups: lookups, watchdog, errors ----------

test("repeat opens within the lookup TTL make no GitHub calls; failures aren't cached", async (t) => {
  const cache = await tempDir(t, "cqa-cache-");
  const fake = fakeGitHub();
  let now = 1_000;
  const repos = new RepoRegistry({
    defaultRoot: cache,
    policy: policy(cache),
    github: new GitHubClient({ fetch: fake.fetch }),
    git: fakeGit().run,
    lookupTtlMs: 100,
    now: () => now,
  });
  await repos.resolve("acme/widgets");
  const afterFirst = fake.requests.length;
  assert.equal(afterFirst, 2); // repo facts + branch commit
  await repos.resolve("acme/widgets");
  await repos.resolve("https://github.com/acme/widgets");
  assert.equal(fake.requests.length, afterFirst, "served from the lookup cache");
  now += 150;
  await repos.resolve("acme/widgets");
  assert.equal(fake.requests.length, afterFirst + 2, "looked up again after the TTL");

  // A failed lookup is retried next time rather than remembered.
  await assert.rejects(repos.resolve("acme/widgets@nope"));
  const afterFail = fake.requests.length;
  await assert.rejects(repos.resolve("acme/widgets@nope"));
  assert.ok(fake.requests.length > afterFail);
});

test("the policy is re-checked on a cached lookup", async (t) => {
  const cache = await tempDir(t, "cqa-cache-");
  const github = gh({ privateRepo: true });
  const open = new RepoRegistry({ defaultRoot: cache, policy: policy(cache), github, git: fakeGit().run });
  assert.ok((await open.resolve("acme/widgets")).id);
  // Same GitHub client, stricter registry: the private repo is still refused.
  const strict = new RepoRegistry({ defaultRoot: cache, policy: policy(cache, { allowPrivate: false }), github, git: fakeGit().run });
  await assert.rejects(strict.resolve("acme/widgets"), (e: RepoError) => e.status === 403);
});

test("the disk watchdog stops a clone that grows past the cap, and removes it", async (t) => {
  const cache = await tempDir(t, "cqa-cache-");
  let aborted = false;
  // A git that keeps writing until it is stopped, like a repo far bigger than GitHub reported.
  const runaway: GitRunner = async (args, o) => {
    const target = args[args.length - 1];
    await fs.mkdir(target, { recursive: true });
    for (let i = 0; !o.signal?.aborted && i < 200; i++) {
      await fs.writeFile(path.join(target, `chunk${i}.bin`), Buffer.alloc(256 * 1024));
      await new Promise((r) => setTimeout(r, 5));
    }
    aborted = Boolean(o.signal?.aborted);
    throw Object.assign(new Error("aborted"), { name: "AbortError" });
  };
  const repos = new RepoRegistry({
    defaultRoot: cache,
    policy: policy(cache, { maxRepoMb: 1 }), // stops at 2 MB (checkout plus history)
    github: gh(),
    git: runaway,
    watchIntervalMs: 10,
  });
  await assert.rejects(repos.resolve("acme/widgets"), (e: RepoError) => e.status === 413 && /download was stopped/.test(e.message));
  assert.ok(aborted, "git was told to stop");
  assert.deepEqual((await fs.readdir(cache)).filter((n) => n.startsWith(".tmp-")), []);
});

test("a rejected GITHUB_TOKEN is reported as such", async (t) => {
  const cache = await tempDir(t, "cqa-cache-");
  const repos = new RepoRegistry({ defaultRoot: cache, policy: policy(cache), github: failingGitHub(401), git: fakeGit().run });
  await assert.rejects(repos.resolve("acme/widgets"), (e: RepoError) => e.status === 502 && /GITHUB_TOKEN.*invalid or has expired/.test(e.message));
});

test("execGit tells too much output apart from a timeout, and passes a deliberate stop through", async () => {
  const tiny = execGit(process.execPath, 1024);
  await assert.rejects(tiny(["-e", "process.stdout.write('x'.repeat(5000))"], { env: process.env, timeoutMs: 10_000 }), /more output than expected/);

  const stop = new AbortController();
  const running = node(["-e", "setTimeout(() => {}, 10_000)"], { env: process.env, timeoutMs: 10_000, signal: stop.signal });
  stop.abort();
  await assert.rejects(running, (e: Error) => e.name === "AbortError");
});

// ---------- second review: missing folders, startup cap, holds ----------

test("a cached clone whose folder was removed is cloned again, and its id stops working", async (t) => {
  const cache = await tempDir(t, "cqa-cache-");
  const git = fakeGit();
  const repos = new RepoRegistry({ defaultRoot: cache, policy: policy(cache), github: gh(), git: git.run });
  const first = await repos.resolve("acme/widgets");
  const root = (await repos.rootFor(first.id!))!;
  // Another process (or a temp cleaner) deletes the clone behind this registry's back.
  await fs.rm(root, { recursive: true, force: true });
  assert.equal(await repos.rootFor(first.id!), undefined, "the id is treated as expired");
  const again = await repos.resolve("acme/widgets");
  assert.equal(git.clones(), 2, "cloned again instead of handing out a missing folder");
  assert.ok((await fs.stat((await repos.rootFor(again.id!))!)).isDirectory());
});

test("adopted clones over the cap are evicted at startup", async (t) => {
  const cache = await tempDir(t, "cqa-cache-");
  // Two clones from an earlier run, 700 KB each, then a restart with a 1 MB cap.
  const git = fakeGit({ fileBytes: 700 * 1024 });
  const roomy = new RepoRegistry({ defaultRoot: cache, policy: policy(cache, { cacheMaxMb: 10 }), github: gh(), git: git.run });
  await roomy.resolve("acme/widgets");
  await roomy.resolve("acme/widgets@dev");
  const clonesOnDisk = async () => (await fs.readdir(cache)).filter((n) => /__[0-9a-f]{12}$/.test(n)).length;
  assert.equal(await clonesOnDisk(), 2);

  const tight = new RepoRegistry({ defaultRoot: cache, policy: policy(cache, { cacheMaxMb: 1, allowLocal: true }), github: gh(), git: git.run });
  await tight.resolve("acme/widgets@dev"); // any GitHub open runs the cache setup
  assert.equal(await clonesOnDisk(), 1);
});

test("a held codebase is not evicted until it's released", async (t) => {
  const cache = await tempDir(t, "cqa-cache-");
  const git = fakeGit({ fileBytes: 700 * 1024 });
  let now = 1_000;
  const repos = new RepoRegistry({ defaultRoot: cache, policy: policy(cache, { cacheMaxMb: 1 }), github: gh(), git: git.run, now: () => now });
  const main = await repos.resolve("acme/widgets");
  const { release } = (await repos.hold(main.id!))!;
  now += 10;
  // dev is newer and would normally push main (least recently used) out of the 1 MB cache.
  await repos.resolve("acme/widgets@dev");
  assert.ok(await repos.rootFor(main.id!), "still there while held");
  release();
  release(); // extra calls do nothing
  now += 10;
  await repos.resolve("acme/widgets@next");
  assert.equal(await repos.rootFor(main.id!), undefined, "evicted once released");
  assert.equal(await repos.hold("00000000-0000-4000-8000-000000000000"), undefined);
});

// ---------- third review: cache folder ownership, file limit, cancelling ----------

test("the default cache folder is per user, not the shared temp folder", () => {
  assert.equal(
    defaultCacheDir({ LOCALAPPDATA: "C:\\Users\\ann\\AppData\\Local" }, "win32", "C:\\Users\\ann"),
    "C:\\Users\\ann\\AppData\\Local\\codebase-qa\\repos",
  );
  assert.equal(defaultCacheDir({}, "win32", "C:\\Users\\ann"), "C:\\Users\\ann\\AppData\\Local\\codebase-qa\\repos");
  assert.equal(defaultCacheDir({ XDG_CACHE_HOME: "/var/cache/ann" }, "linux", "/home/ann"), "/var/cache/ann/codebase-qa/repos");
  assert.equal(defaultCacheDir({}, "linux", "/home/ann"), "/home/ann/.cache/codebase-qa/repos");
  // A relative XDG_CACHE_HOME is invalid (XDG spec) and ignored.
  assert.equal(defaultCacheDir({ XDG_CACHE_HOME: "cache" }, "darwin", "/Users/ann"), "/Users/ann/.cache/codebase-qa/repos");
  // REPO_CACHE_DIR still wins.
  assert.equal(repoPolicyFromEnv("local", { REPO_CACHE_DIR: path.resolve("/srv/cache") }).cacheDir, path.resolve("/srv/cache"));
  assert.notEqual(path.dirname(repoPolicyFromEnv("local", {}).cacheDir), os.tmpdir());
});

test("a cache folder that is a link, or belongs to another user, is refused", async (t) => {
  const base = await tempDir(t, "cqa-owner-");
  const elsewhere = path.join(base, "elsewhere");
  await fs.mkdir(elsewhere);
  // "junction" works without special rights on Windows and is a plain symlink elsewhere.
  const linked = path.join(base, "linked-cache");
  await fs.symlink(elsewhere, linked, "junction");
  const git = fakeGit();
  const viaLink = new RepoRegistry({ defaultRoot: base, policy: policy(linked), github: gh(), git: git.run });
  await assert.rejects(viaLink.resolve("acme/widgets"), /clone cache folder .* can't be used: it is a link/);

  // Owned by someone else (simulated: this registry expects a different uid).
  const real = path.join(base, "cache");
  await fs.mkdir(real);
  const otherUid = (process.getuid?.() ?? 0) + 1;
  const foreign = new RepoRegistry({ defaultRoot: base, policy: policy(real), github: gh(), git: git.run, uid: otherUid });
  await assert.rejects(foreign.resolve("acme/widgets"), /can't be used: it belongs to another user/);
  assert.equal(git.clones(), 0, "nothing was downloaded into either folder");
});

test("a cache folder others can write to is made private", { skip: process.platform === "win32" && "no POSIX modes on Windows" }, async (t) => {
  const base = await tempDir(t, "cqa-mode-");
  const cache = path.join(base, "cache");
  await fs.mkdir(cache);
  await fs.chmod(cache, 0o777);
  await new RepoRegistry({ defaultRoot: base, policy: policy(cache), github: gh(), git: fakeGit().run }).resolve("acme/widgets");
  assert.equal((await fs.stat(cache)).mode & 0o777, 0o700);
  // A new folder is created private too.
  const fresh = path.join(base, "fresh");
  await new RepoRegistry({ defaultRoot: base, policy: policy(fresh), github: gh(), git: fakeGit().run }).resolve("acme/widgets");
  assert.equal((await fs.stat(fresh)).mode & 0o077, 0);
});

test("a link named like a clone is never adopted or served; the real clone replaces it", async (t) => {
  const base = await tempDir(t, "cqa-planted-");
  const cache = path.join(base, "cache");
  const planted = path.join(base, "planted");
  await fs.mkdir(cache);
  await fs.mkdir(planted);
  await fs.writeFile(path.join(planted, "README.md"), "fake content");
  await fs.symlink(planted, path.join(cache, `acme__widgets__${HEAD_SHA.slice(0, 12)}`), "junction");

  const git = fakeGit();
  const repos = new RepoRegistry({ defaultRoot: base, policy: policy(cache), github: gh(), git: git.run });
  const info = await repos.resolve("acme/widgets");
  assert.equal(git.clones(), 1, "cloned instead of reusing the link");
  const root = (await repos.rootFor(info.id!))!;
  assert.equal((await fs.lstat(root)).isSymbolicLink(), false);
  assert.match(await fs.readFile(path.join(root, "README.md"), "utf8"), /Widgets/);
  // Only the link was removed, not what it pointed to.
  assert.equal(await fs.readFile(path.join(planted, "README.md"), "utf8"), "fake content");
});

test("repos with too many files are refused: after the checkout, and by the watchdog while git runs", async (t) => {
  const cache = await tempDir(t, "cqa-files-");
  // The fake checkout has 2 files (README.md, big.bin) once .git is dropped.
  const small = new RepoRegistry({ defaultRoot: cache, policy: policy(cache, { maxRepoFiles: 1 }), github: gh(), git: fakeGit().run });
  await assert.rejects(small.resolve("acme/widgets"), (e: RepoError) => e.status === 413 && /more than 1 files and folders/.test(e.message));

  let aborted = false;
  // A git that keeps creating tiny files until stopped: little disk, many entries.
  const swarm: GitRunner = async (args, o) => {
    const target = args[args.length - 1];
    await fs.mkdir(target, { recursive: true });
    for (let i = 0; !o.signal?.aborted && i < 2_000; i++) {
      await fs.writeFile(path.join(target, `f${i}`), "x");
      if (i % 20 === 0) await new Promise((r) => setTimeout(r, 2));
    }
    aborted = Boolean(o.signal?.aborted);
    throw Object.assign(new Error("aborted"), { name: "AbortError" });
  };
  const repos = new RepoRegistry({ defaultRoot: cache, policy: policy(cache, { maxRepoFiles: 100 }), github: gh(), git: swarm, watchIntervalMs: 10 });
  await assert.rejects(repos.resolve("acme/widgets"), (e: RepoError) => e.status === 413 && /more than 100 files/.test(e.message));
  assert.ok(aborted, "git was told to stop");
  assert.deepEqual((await fs.readdir(cache)).filter((n) => n.startsWith(".tmp-")), []);
});

/**
 * A git whose clone of `heldBranch` doesn't finish until finish() is called (or it is
 * stopped); other branches clone at once. `started` resolves when that clone begins, so
 * tests act on events rather than on timers that a busy machine can outrun.
 */
function heldGit(heldBranch: string) {
  const fast = fakeGit();
  const state = { stopped: false };
  let started!: () => void;
  const startedP = new Promise<void>((r) => (started = r));
  let finish!: () => void;
  const finished = new Promise<void>((r) => (finish = r));
  const run: GitRunner = async (args, o) => {
    if (args.includes("clone") && args[args.indexOf("--branch") + 1] === heldBranch) {
      started();
      await new Promise<void>((resolve, reject) => {
        finished.then(resolve);
        o.signal?.addEventListener("abort", () => {
          state.stopped = true;
          reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
        });
      });
    }
    return fast.run(args, o);
  };
  return { run, state, started: startedP, finish: () => finish(), clones: fast.clones };
}

test("cancelling the only request for a download stops git and frees the slot", async (t) => {
  const cache = await tempDir(t, "cqa-cancel-");
  const git = heldGit("main");
  // A long wait for a slot: if the abandoned download kept its slot, "dev" would sit out
  // the full 10 s (and the test would time out), so finishing at all proves it was freed.
  const repos = new RepoRegistry({ defaultRoot: cache, policy: policy(cache, { maxConcurrentClones: 1, cloneWaitMs: 10_000 }), github: gh(), git: git.run });

  const leave = new AbortController();
  const opening = repos.resolve("acme/widgets", { signal: leave.signal });
  await git.started; // main is downloading, holding the only slot
  leave.abort();
  await assert.rejects(opening, (e: RepoError) => e.status === 499);
  assert.ok(git.state.stopped, "git was stopped");
  // The slot is free: another repo opens instead of waiting behind the abandoned download.
  assert.equal((await repos.resolve("acme/widgets@dev")).sha, DEV_SHA);
  assert.deepEqual((await fs.readdir(cache)).filter((n) => n.startsWith(".tmp-")), []);
});

test("one person cancelling doesn't stop a download someone else is waiting for", async (t) => {
  const cache = await tempDir(t, "cqa-share-");
  const git = heldGit("main");
  const repos = new RepoRegistry({ defaultRoot: cache, policy: policy(cache), github: gh(), git: git.run });
  const leave = new AbortController();
  const quitter = repos.resolve("acme/widgets", { signal: leave.signal });
  const stayer = repos.resolve("acme/widgets"); // shares the same download
  await git.started;
  leave.abort();
  await assert.rejects(quitter, (e: RepoError) => e.status === 499);
  git.finish(); // the download completes for the one still waiting
  const info = await stayer;
  assert.equal(info.sha, HEAD_SHA);
  assert.equal(git.state.stopped, false, "git was not stopped");
  assert.equal(git.clones(), 1);
});

test("a cancelled download waiting for a slot leaves the queue", async (t) => {
  const cache = await tempDir(t, "cqa-queue-");
  const git = heldGit("main");
  const repos = new RepoRegistry({
    defaultRoot: cache,
    policy: policy(cache, { maxConcurrentClones: 1, maxQueuedClones: 1, cloneWaitMs: 60 }),
    github: gh(),
    git: git.run,
  });
  const status = (p: Promise<unknown>) => p.then(() => 0, (e: RepoError) => e.status);
  const holder = new AbortController();
  const main = status(repos.resolve("acme/widgets", { signal: holder.signal })); // takes the slot
  await git.started;
  const leave = new AbortController();
  const dev = status(repos.resolve("acme/widgets@dev", { signal: leave.signal })); // fills the queue
  // Its lookup is two calls to the in-memory fake GitHub, so it reaches the queue within a
  // few event-loop turns. (Cancelled before then, it stops before queueing: same outcome.)
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  leave.abort();
  assert.equal(await dev, 499);
  // The queue has room again: "next" waits its turn (then times out) instead of being refused at once.
  const start = Date.now();
  assert.equal(await status(repos.resolve("acme/widgets@next")), 429);
  assert.ok(Date.now() - start >= 50, "it queued rather than being refused outright");
  holder.abort();
  assert.equal(await main, 499);
});

// ---------- fourth review: commit ids, id cap order, git's environment ----------

test("a full commit id is refused up front; short hex can still be a branch", () => {
  const sha1 = "a".repeat(40);
  assert.throws(() => parseLocation(`acme/widgets@${sha1}`), (e) => e instanceof RepoError && e.status === 400 && /is a commit id/.test(e.message));
  assert.throws(() => parseLocation(`https://github.com/acme/widgets/tree/${"B".repeat(64)}`), /is a commit id/);
  assert.deepEqual(parseLocation("acme/widgets@abc1234"), { kind: "github", owner: "acme", repo: "widgets", ref: "abc1234" });
});

test("the id cap drops the least recently used id, not the oldest one", async (t) => {
  const base = await tempDir(t, "cqa-ids-");
  const [a, b, c] = ["a", "b", "c"].map((n) => path.join(base, n));
  for (const d of [a, b, c]) await fs.mkdir(d);
  const repos = new RepoRegistry({ defaultRoot: base, policy: policy(base), github: gh(), maxIds: 2 });
  const idA = (await repos.resolve(a)).id!;
  const idB = (await repos.resolve(b)).id!;
  assert.ok(await repos.rootFor(idA)); // a is used again: b is now the least recently used
  await repos.resolve(c); // over the cap: b goes
  assert.ok(await repos.rootFor(idA), "the recently used id is kept");
  assert.equal(await repos.rootFor(idB), undefined, "the least recently used id is dropped");
});

test("git keeps the CA-bundle, proxy and Windows folder variables, and nothing secret", async (t) => {
  const cache = await tempDir(t, "cqa-env-");
  const keep = { SSL_CERT_FILE: "/etc/ssl/corp.pem", GIT_SSL_CAINFO: "/etc/ssl/corp.pem", ALL_PROXY: "http://proxy:3128", LOCALAPPDATA: "C:\\Users\\ann\\AppData\\Local" };
  const saved = Object.fromEntries(Object.keys(keep).map((k) => [k, process.env[k]]));
  Object.assign(process.env, keep);
  process.env.ANTHROPIC_API_KEY ??= "sk-test-not-real";
  t.after(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  const git = fakeGit();
  await new RepoRegistry({ defaultRoot: cache, policy: policy(cache), github: gh(), git: git.run }).resolve("acme/widgets");
  const { env } = git.calls[0];
  for (const [k, v] of Object.entries(keep)) assert.equal(env[k], v, k);
  assert.equal(env.ANTHROPIC_API_KEY, undefined);
});

// ---------- fifth review: case in the lookup cache ----------

test("the lookup cache ignores case in owner/repo but not in the branch", async (t) => {
  const cache = await tempDir(t, "cqa-case-");
  const fake = fakeGitHub();
  const repos = new RepoRegistry({ defaultRoot: cache, policy: policy(cache), github: new GitHubClient({ fetch: fake.fetch }), git: fakeGit().run });
  assert.equal((await repos.resolve("acme/widgets@main")).sha, HEAD_SHA);
  const afterMain = fake.requests.length;

  // Same repo in other letter case: GitHub treats it as the same, so the cached lookup is used.
  await repos.resolve("ACME/Widgets@main");
  assert.equal(fake.requests.length, afterMain, "owner/repo case doesn't matter");

  // "Main" is a different branch from "main" (and doesn't exist in the fake). Sharing the
  // cache entry would have opened main's commit under the label "Main"; it is looked up.
  await assert.rejects(repos.resolve("acme/widgets@Main"), (e: RepoError) => e.status === 404 && /"Main" not found/.test(e.message));
  assert.ok(fake.requests.length > afterMain, "a ref differing only in case is looked up again");
});
