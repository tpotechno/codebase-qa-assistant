import fs from "node:fs/promises";
import type { Stats } from "node:fs";
import os from "node:os";
import { performance } from "node:perf_hooks";
import path from "node:path";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { GitHubError, type GitHubClient, type RepoSummary } from "./github.ts";
import { isInside } from "./tools.ts";

/**
 * Lets a person choose which codebase Ask works on: a local folder, or a GitHub repository
 * that is shallow-cloned into a cache.
 *
 * The choice is the person's, never the model's. A location is resolved here into a
 * server-issued id; the MCP server then serves that root at /mcp/<id> (see mcp-server.ts).
 * The tools themselves are unchanged and still cannot name a root.
 *
 * GitHub repos are untrusted input, so they are cloned defensively (see SAFE_GIT_CONFIG and
 * gitEnv) and checked for size before and after download.
 */

/** Where the server runs, which decides the defaults below. */
export type RepoMode = "local" | "hosted" | "demo";

export interface RepoPolicy {
  /** Allow local folders at all. */
  allowLocal: boolean;
  /** If non-empty, local folders must be inside one of these. Empty means any folder. */
  allowedRoots: string[];
  /** Allow GitHub repos (cloned on demand). */
  allowGitHub: boolean;
  /** Allow private GitHub repos (needs a token that can read them). */
  allowPrivate: boolean;
  /** Largest repo to open, in MB (GitHub's reported size, and the checkout on disk). */
  maxRepoMb: number;
  /**
   * Most files and folders a checkout may have. Bytes alone don't bound the work: a repo of
   * many tiny files is cheap on disk but expensive to measure and to search.
   */
  maxRepoFiles: number;
  /** Total disk the clone cache may use, in MB; least recently used clones go first. */
  cacheMaxMb: number;
  maxConcurrentClones: number;
  /**
   * How long a download may wait for a free slot before it is refused (429), and how many
   * may wait at once. A short queue rides out one slow clone; the cap keeps a burst of
   * requests on the public demo from piling up.
   */
  cloneWaitMs: number;
  maxQueuedClones: number;
  cloneTimeoutMs: number;
  cacheDir: string;
}

const MB = 1024 * 1024;

/** Defaults per mode; see docs/repo_selection_design.md for the reasoning. */
const DEFAULTS: Record<RepoMode, { maxRepoMb: number; maxFiles: number; cacheMaxMb: number; clones: number; waitMs: number; queued: number; timeoutMs: number }> = {
  local: { maxRepoMb: 500, maxFiles: 200_000, cacheMaxMb: 2_000, clones: 2, waitMs: 120_000, queued: 4, timeoutMs: 120_000 },
  hosted: { maxRepoMb: 200, maxFiles: 100_000, cacheMaxMb: 1_000, clones: 1, waitMs: 60_000, queued: 4, timeoutMs: 120_000 },
  demo: { maxRepoMb: 50, maxFiles: 50_000, cacheMaxMb: 500, clones: 1, waitMs: 30_000, queued: 3, timeoutMs: 60_000 },
};

/**
 * Where clones go when REPO_CACHE_DIR isn't set: a per-user cache folder, not the shared
 * system temp folder, so another account on the same machine can't create or plant files
 * in it ahead of time. Windows: %LOCALAPPDATA%\codebase-qa\repos (private to the user);
 * elsewhere: $XDG_CACHE_HOME or ~/.cache, then codebase-qa/repos. ensureCache still checks
 * the folder's owner and permissions, whichever folder is used.
 */
export function defaultCacheDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = os.homedir(),
): string {
  if (platform === "win32") {
    const base = env.LOCALAPPDATA?.trim() || (home && path.win32.join(home, "AppData", "Local"));
    if (base) return path.win32.join(base, "codebase-qa", "repos");
  } else {
    // The XDG spec says a relative XDG_CACHE_HOME is invalid and must be ignored.
    const xdg = env.XDG_CACHE_HOME?.trim();
    const base = xdg && path.posix.isAbsolute(xdg) ? xdg : home && path.posix.join(home, ".cache");
    if (base) return path.posix.join(base, "codebase-qa", "repos");
  }
  // No home folder at all (rare, e.g. a locked-down service account): a temp folder with
  // the user's id in its name. The ownership check in ensureCache still applies.
  return path.join(os.tmpdir(), `codebase-qa-repos-${process.getuid?.() ?? "user"}`);
}

/** A whole number above zero from the environment; unset or blank means the fallback. */
export function parsePositiveInt(raw: string | undefined, fallback: number, name: string): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) throw new Error(`${name} must be a whole number above 0 (got "${raw}").`);
  return n;
}

/**
 * Build the policy from the environment. Throws with a clear message on a bad number.
 *   REPO_ALLOWED_ROOTS  comma-separated folders local paths must be inside (local: optional;
 *                       hosted: local folders are off unless this is set; demo: always off)
 *   REPO_ALLOW_GITHUB   "false" turns GitHub cloning off
 *   REPO_MAX_MB, REPO_MAX_FILES, REPO_CACHE_MAX_MB, REPO_CACHE_DIR (see defaultCacheDir)
 */
export function repoPolicyFromEnv(mode: RepoMode, env: NodeJS.ProcessEnv = process.env): RepoPolicy {
  const d = DEFAULTS[mode];
  const allowedRoots =
    mode === "demo"
      ? []
      : (env.REPO_ALLOWED_ROOTS ?? "")
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
          .map((p) => path.resolve(p));
  return {
    // Locally the person owns the machine; hosted, only explicitly allowed folders; the
    // public demo never opens container folders.
    allowLocal: mode === "local" || (mode === "hosted" && allowedRoots.length > 0),
    allowedRoots,
    allowGitHub: env.REPO_ALLOW_GITHUB?.trim().toLowerCase() !== "false",
    // The public demo has no token and must not be able to reach private code anyway.
    allowPrivate: mode !== "demo",
    maxRepoMb: parsePositiveInt(env.REPO_MAX_MB, d.maxRepoMb, "REPO_MAX_MB"),
    maxRepoFiles: parsePositiveInt(env.REPO_MAX_FILES, d.maxFiles, "REPO_MAX_FILES"),
    cacheMaxMb: parsePositiveInt(env.REPO_CACHE_MAX_MB, d.cacheMaxMb, "REPO_CACHE_MAX_MB"),
    maxConcurrentClones: d.clones,
    cloneWaitMs: d.waitMs,
    maxQueuedClones: d.queued,
    cloneTimeoutMs: d.timeoutMs,
    cacheDir: path.resolve(env.REPO_CACHE_DIR?.trim() || defaultCacheDir(env)),
  };
}

/** A failure to show the person, with the HTTP status the web API should answer with. */
export class RepoError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "RepoError";
  }
}

export type Location =
  | { kind: "local"; path: string }
  | { kind: "github"; owner: string; repo: string; ref?: string };

// GitHub's own rules for user/org names, plus a conservative repo-name and branch pattern.
// The branch must not start with "-", so it can never be read by git as an option.
const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const REPO = /^[A-Za-z0-9._-]{1,100}$/;
const REF = /^[A-Za-z0-9_][A-Za-z0-9._/-]{0,199}$/;
/** A full SHA-1 (40 hex) or SHA-256 (64 hex) commit id, refused as a ref (see github()). */
const COMMIT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
const GITHUB_URL =
  /^(?:https?:\/\/)?(?:www\.)?github\.com\/([^/\s]+)\/([^/\s?#]+?)(?:\.git)?(?:\/tree\/([^\s?#]+?))?\/?(?:[?#].*)?$/i;
const SHORTHAND = /^([^/\s@\\]+)\/([^/\s@\\]+?)(?:\.git)?(?:@(\S+))?$/;

const HOW_TO =
  "Enter a full folder path (e.g. C:\\source\\repos\\my-app) or a GitHub repository " +
  "(owner/repo, owner/repo@branch or a github.com URL).";

/**
 * Work out what the person typed. Absolute paths are folders; `owner/repo[@ref]` and
 * github.com URLs are GitHub. Relative paths are refused rather than guessed at, since
 * "relative to what" isn't obvious on a server.
 */
export function parseLocation(input: string, isAbsolute: (p: string) => boolean = path.isAbsolute): Location {
  // Windows "Copy as path" wraps the path in quotes; accept that.
  const s = input.trim().replace(/^"(.*)"$/, "$1").trim();
  if (!s) throw new RepoError(400, HOW_TO);

  const url = GITHUB_URL.exec(s);
  if (url) return github(url[1], url[2], url[3]);
  if (isAbsolute(s)) return { kind: "local", path: s };
  const short = SHORTHAND.exec(s);
  if (short) return github(short[1], short[2], short[3]);
  throw new RepoError(400, HOW_TO);
}

function github(owner: string, repo: string, ref?: string): Location {
  const badRef = ref !== undefined && (!REF.test(ref) || ref.includes("..") || ref.endsWith("/") || ref.endsWith(".lock"));
  if (!OWNER.test(owner) || !REPO.test(repo) || repo === "." || repo === ".." || badRef) {
    throw new RepoError(400, `That doesn't look like a GitHub repository. ${HOW_TO}`);
  }
  // A full commit id would pass GitHub's lookup but not `git clone --branch`, which takes
  // only branches and tags, so it would fail later as a vague 502. Say so up front instead.
  // (A shorter hex string can be a real branch name, so only full ids are refused.)
  if (ref !== undefined && COMMIT_ID.test(ref)) {
    throw new RepoError(400, `"${ref}" is a commit id. Enter a branch or tag instead (owner/repo@branch).`);
  }
  return { kind: "github", owner, repo, ref };
}

/** What the UI is told about a chosen codebase. The cache path of a clone is not exposed. */
export interface RepoInfo {
  /** Server-issued id to send with each question; null for the server's built-in repo. */
  id: string | null;
  name: string;
  /** Longer description: the folder path, or owner/repo@branch. */
  label: string;
  kind: "builtin" | "local" | "github";
  /** Commit that was cloned (GitHub only). */
  sha?: string;
  url?: string;
}

/**
 * Runs git with an argument list (never through a shell) and returns stdout. `signal` stops
 * it early (the clone's disk watchdog uses this); the promise then rejects with an AbortError.
 */
export type GitRunner = (
  args: string[],
  opts: { cwd?: string; env: NodeJS.ProcessEnv; timeoutMs: number; signal?: AbortSignal },
) => Promise<string>;

/**
 * A GitRunner backed by a real executable. `command` is "git" in normal use; tests point it
 * at another program (and a small `maxBufferBytes`) to check the error handling without git
 * or a network.
 */
export const execGit = (command = "git", maxBufferBytes = 4 * MB): GitRunner => (args, opts) =>
  new Promise((resolve, reject) => {
    execFile(
      command,
      args,
      { cwd: opts.cwd, env: opts.env, timeout: opts.timeoutMs, signal: opts.signal, windowsHide: true, maxBuffer: maxBufferBytes },
      (err, stdout, stderr) => {
        if (!err) return resolve(stdout);
        const e = err as NodeJS.ErrnoException & { killed?: boolean };
        // Stopped on purpose (the signal fired): pass the AbortError through for the caller.
        if (e.name === "AbortError") return reject(e);
        // Node also kills the child when its output passes maxBuffer, with `killed` set, so
        // that case is checked by its code first rather than mistaken for a timeout.
        if (e.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return reject(new Error("git produced more output than expected"));
        if (e.killed) return reject(new Error("the download took too long"));
        // Last line of git's stderr is the useful part ("fatal: Remote branch x not found").
        const last = String(stderr).trim().split(/\r?\n/).pop();
        reject(new Error(last || err.message));
      },
    );
  });

export const defaultGit: GitRunner = execGit();

/**
 * Settings for every git call on an untrusted repository:
 * - symlinks are checked out as plain files, so none can point outside the clone
 *   (read_file's real-path check would refuse them anyway; this is a second layer);
 * - hooks are pointed at a folder that doesn't exist, and fsmonitor is off, so nothing
 *   from git config runs a program;
 * - only https is allowed, so a crafted URL or submodule can't use another transport.
 */
const safeGitConfig = (noHooksDir: string) => [
  "-c", "core.symlinks=false",
  "-c", `core.hooksPath=${noHooksDir}`,
  "-c", "core.fsmonitor=false",
  "-c", "protocol.allow=never",
  "-c", "protocol.https.allow=always",
  "-c", "core.longpaths=true",
  "-c", "advice.detachedHead=false",
];

/**
 * Environment variables git may inherit; everything else (API keys included) is dropped.
 * Besides the basics, this keeps what git needs on Windows (LOCALAPPDATA, APPDATA,
 * PROGRAMDATA) and behind a corporate proxy or TLS-inspecting firewall: the proxy variables
 * and the CA-bundle variables git and its TLS library read. None of these carry secrets
 * the model could reach, and git's own config is still ignored (GIT_CONFIG_GLOBAL/NOSYSTEM).
 * A setup that needs anything else shows up as "Could not download <repo>: <git's error>".
 */
const PASS_THROUGH = new Set([
  "PATH", "SYSTEMROOT", "WINDIR", "COMSPEC", "TEMP", "TMP", "TMPDIR", "HOME", "USERPROFILE",
  "LOCALAPPDATA", "APPDATA", "PROGRAMDATA",
  "LANG", "LC_ALL",
  "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "ALL_PROXY",
  "SSL_CERT_FILE", "SSL_CERT_DIR", "GIT_SSL_CAINFO", "GIT_SSL_CAPATH", "CURL_CA_BUNDLE",
]);

interface Entry {
  info: RepoInfo;
  root: string;
  lastUsed: number;
}

interface Clone {
  dir: string;
  bytes: number;
  lastUsed: number;
}

export interface RepoRegistryOptions {
  /** The server's built-in repository (REPO_PATH, or the demo's own source). */
  defaultRoot: string;
  policy: RepoPolicy;
  /** For repo metadata. Its token, if any, lets private repos resolve. */
  github: GitHubClient;
  /** Sent to git as an HTTP header for github.com, never in a URL or an argument. */
  cloneToken?: string;
  /** Injectable for tests, so they never run git or touch the network. */
  git?: GitRunner;
  /** How long an unused id stays valid. Default 6 hours. */
  idTtlMs?: number;
  /** Most ids kept at once; the least recently used goes first. Default 200. */
  maxIds?: number;
  /**
   * How long a GitHub lookup (repo facts plus the branch's commit) is reused. Default 5
   * minutes. Opening the same repo again then costs no API calls, which matters on the
   * public demo, where every visitor shares one unauthenticated rate limit (60 an hour).
   */
  lookupTtlMs?: number;
  /**
   * How often the disk watchdog measures a running clone, at the least. Default 1 second;
   * it backs off when measuring takes longer (see clone).
   */
  watchIntervalMs?: number;
  /**
   * The user id the cache folder and its clones must belong to. Default: this process's
   * (process.getuid()); undefined on Windows, where there are no uids and the per-user
   * default folder is already private. Injectable so tests can simulate another owner.
   */
  uid?: number;
  now?: () => number;
}

/** One GitHub download in progress, shared by everyone who asked for the same commit. */
interface Download {
  work: Promise<{ dir: string; sha: string }>;
  /** Stops git (or the wait for a slot) once nobody is waiting for the result any more. */
  stop: AbortController;
  /** Requests still waiting for this download. */
  followers: number;
}

const MAX_IDS = 200; // default for RepoRegistryOptions.maxIds
const MAX_LOOKUPS = 100;

/** What GitHub said about a repo and branch, kept briefly by RepoRegistry. */
interface Lookup {
  meta: RepoSummary;
  branch: string;
  sha: string;
}

export class RepoRegistry {
  private readonly policy: RepoPolicy;
  private readonly git: GitRunner;
  private readonly now: () => number;
  private readonly idTtlMs: number;
  private readonly maxIds: number;
  private readonly byId = new Map<string, Entry>();
  private readonly idByRoot = new Map<string, string>();
  private readonly clones = new Map<string, Clone>();
  private readonly inFlight = new Map<string, Download>();
  private readonly lookups = new Map<string, { at: number; lookup: Promise<Lookup> }>();
  private readonly lookupTtlMs: number;
  private readonly watchIntervalMs: number;
  private readonly uid: number | undefined;
  private activeClones = 0;
  /** Downloads waiting for a slot, oldest first; each is resolved when one frees up. */
  private readonly waiting: Array<() => void> = [];
  /** How many running questions are using each root; held roots are never evicted. */
  private readonly holds = new Map<string, number>();
  private cacheReady?: Promise<void>;

  constructor(private readonly opts: RepoRegistryOptions) {
    this.policy = opts.policy;
    this.git = opts.git ?? defaultGit;
    this.now = opts.now ?? Date.now;
    this.idTtlMs = opts.idTtlMs ?? 6 * 60 * 60_000;
    this.maxIds = opts.maxIds ?? MAX_IDS;
    this.lookupTtlMs = opts.lookupTtlMs ?? 5 * 60_000;
    this.watchIntervalMs = opts.watchIntervalMs ?? 1_000;
    this.uid = "uid" in opts ? opts.uid : process.getuid?.();
  }

  /** What the UI may offer: folders, GitHub repos, or neither. */
  get choice(): { local: boolean; github: boolean } {
    return { local: this.policy.allowLocal, github: this.policy.allowGitHub };
  }

  defaultRepo(): RepoInfo {
    const root = this.opts.defaultRoot;
    return { id: null, name: path.basename(root) || root, label: root, kind: "builtin" };
  }

  /** The root and info for an id from resolve(), or undefined if it's unknown or expired. */
  async lookup(id: string): Promise<{ root: string; info: RepoInfo } | undefined> {
    return this.find(id, false);
  }

  /**
   * lookup, optionally taking a hold. The hold is taken in the same synchronous step as the
   * final check, so eviction (which also checks holds synchronously, before it deletes
   * anything) can never slip in between "the folder is there" and "it is held".
   */
  private async find(id: string, takeHold: boolean): Promise<{ root: string; info: RepoInfo } | undefined> {
    const entry = this.byId.get(id);
    if (!entry) return undefined;
    if (this.now() - entry.lastUsed >= this.idTtlMs) {
      this.forget(id);
      return undefined;
    }
    // The folder may have gone: deleted by another process sharing the cache, an OS temp
    // cleaner, or a person removing a local folder. Treat the id as expired, so the person
    // is asked to open the codebase again instead of every tool failing with "could not
    // read". The check is an async stat, so a slow disk (e.g. a network share under
    // REPO_ALLOWED_ROOTS) delays only this request, never the whole server.
    const present = await exists(entry.root);
    // Something else may have changed the id while the stat ran (evicted, expired, replaced).
    if (this.byId.get(id) !== entry) return undefined;
    if (!present) {
      this.forget(id);
      this.clones.delete(entry.root);
      return undefined;
    }
    entry.lastUsed = this.now();
    // Move the id to the end of byId, so the id cap in register drops the least recently used.
    this.byId.delete(id);
    this.byId.set(id, entry);
    const clone = this.clones.get(entry.root);
    if (clone) clone.lastUsed = entry.lastUsed; // keeps a clone in use from being evicted first
    if (takeHold) this.holds.set(entry.root, (this.holds.get(entry.root) ?? 0) + 1);
    return { root: entry.root, info: entry.info };
  }

  /**
   * Look up an id and keep its codebase from being evicted while something uses it, e.g.
   * for the length of one Ask run (an agent loop can outlast newer downloads that would
   * otherwise push its clone out of the cache). Returns the root and info with a release
   * function to call when done (extra calls do nothing), or undefined if the id is unknown
   * or expired. Checking and holding are one step, so nothing can evict the clone between them.
   */
  async hold(id: string): Promise<{ root: string; info: RepoInfo; release: () => void } | undefined> {
    const found = await this.find(id, true); // the hold is already taken when this returns
    if (!found) return undefined;
    const root = found.root;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      const left = (this.holds.get(root) ?? 1) - 1;
      if (left > 0) this.holds.set(root, left);
      else this.holds.delete(root);
    };
    return { ...found, release };
  }

  /** Just the root, for the MCP server's /mcp/<id> route. */
  async rootFor(id: string): Promise<string | undefined> {
    return (await this.lookup(id))?.root;
  }

  /**
   * Turn what the person typed into a confined root and an id for it. Throws RepoError.
   * `signal`: the person gave up (e.g. closed the page). Their wait ends at once, and a
   * download nobody else is waiting for is stopped (see follow).
   */
  async resolve(input: string, opts: { signal?: AbortSignal } = {}): Promise<RepoInfo> {
    const loc = parseLocation(input);
    if (opts.signal?.aborted) throw cancelledError();
    const { root, info } = loc.kind === "local" ? await this.resolveLocal(loc.path) : await this.resolveGitHub(loc, opts.signal);
    return this.register(root, info);
  }

  private async resolveLocal(p: string): Promise<{ root: string; info: Omit<RepoInfo, "id"> }> {
    if (!this.policy.allowLocal) {
      throw new RepoError(403, "This server doesn't open local folders. Enter a GitHub repository instead, e.g. owner/repo.");
    }
    const abs = path.resolve(p);
    // Real path, so the allowlist check can't be sidestepped with a symlink or junction.
    const real = await fs.realpath(abs).catch(() => undefined);
    if (!real) throw new RepoError(404, `Folder not found: ${abs}`);
    if (!(await fs.stat(real)).isDirectory()) throw new RepoError(400, `Not a folder: ${abs}`);

    if (this.policy.allowedRoots.length) {
      const roots = await Promise.all(this.policy.allowedRoots.map((r) => fs.realpath(r).catch(() => r)));
      if (!roots.some((r) => isInside(r, real))) {
        throw new RepoError(403, `${abs} is outside the folders this server may open (REPO_ALLOWED_ROOTS).`);
      }
    }
    return { root: real, info: { name: path.basename(real) || real, label: real, kind: "local" } };
  }

  private async resolveGitHub(loc: { owner: string; repo: string; ref?: string }, signal?: AbortSignal): Promise<{ root: string; info: Omit<RepoInfo, "id"> }> {
    if (!this.policy.allowGitHub) throw new RepoError(403, "This server doesn't open GitHub repositories.");

    // 1 and 2: what GitHub says about the repo and branch (cached briefly, see lookupGitHub).
    // The policy checks run on every request, cached or not, so a cached answer can't
    // bypass them.
    const { meta, branch, sha } = await this.lookupGitHub(loc);
    // The lookup is two short API calls, shared with other visitors, so it isn't cancelled
    // midway; but a person who left during it doesn't start a download.
    if (signal?.aborted) throw cancelledError();
    if (meta.private && !this.policy.allowPrivate) {
      throw new RepoError(403, "Only public repositories can be opened here.");
    }
    if (meta.sizeKb > this.policy.maxRepoMb * 1024) {
      throw new RepoError(
        413,
        `${meta.fullName} is about ${Math.ceil(meta.sizeKb / 1024)} MB; this server opens repositories up to ${this.policy.maxRepoMb} MB.`,
      );
    }

    // 3. Clone (or reuse). GitHub's canonical owner/repo casing names the folder.
    const [owner, repo] = meta.fullName.split("/");
    const clone = await this.checkout(owner ?? loc.owner, repo ?? loc.repo, branch, sha, signal);
    return {
      root: clone.dir,
      info: { name: meta.fullName, label: `${meta.fullName}@${branch}`, kind: "github", sha: clone.sha, url: meta.url },
    };
  }

  /**
   * Ask GitHub for the repo's facts (size, default branch, visibility) and the commit its
   * branch points at. Both are needed before cloning: the facts so private and oversized
   * repos are refused before any download, the commit so a repeat visit reuses the cached
   * clone until the branch moves.
   *
   * Answers are reused for lookupTtlMs, and concurrent requests share one in-flight lookup,
   * so opening a popular repo doesn't spend GitHub's rate limit on every visitor. Failures
   * aren't cached.
   */
  private lookupGitHub(loc: { owner: string; repo: string; ref?: string }): Promise<Lookup> {
    // GitHub treats owner and repo names case-insensitively, so those are lowercased; branch
    // and tag names are case-sensitive (Main and main can both exist), so the ref is kept
    // exactly as typed. Otherwise one would be served the other's commit for the TTL.
    const key = `${`${loc.owner}/${loc.repo}`.toLowerCase()}@${loc.ref ?? ""}`;
    const now = this.now();
    const hit = this.lookups.get(key);
    if (hit && now - hit.at < this.lookupTtlMs) return hit.lookup;

    for (const [k, v] of this.lookups) if (now - v.at >= this.lookupTtlMs) this.lookups.delete(k);
    while (this.lookups.size >= MAX_LOOKUPS) this.lookups.delete(this.lookups.keys().next().value!);

    const name = `${loc.owner}/${loc.repo}`;
    const lookup = (async (): Promise<Lookup> => {
      const meta = await this.opts.github.getRepo(loc.owner, loc.repo).catch((e) => {
        throw githubError(e, name);
      });
      const branch = loc.ref ?? meta.defaultBranch;
      const sha = await this.opts.github.getCommitSha(loc.owner, loc.repo, branch).catch((e) => {
        // GitHub answers 422 ("No commit found") or 404 for a branch or tag that doesn't exist.
        if (e instanceof GitHubError && (e.status === 404 || e.status === 422)) {
          throw new RepoError(404, `Branch or tag "${branch}" not found in ${meta.fullName}.`);
        }
        throw githubError(e, name);
      });
      return { meta, branch, sha };
    })();
    this.lookups.set(key, { at: now, lookup });
    lookup.catch(() => {
      if (this.lookups.get(key)?.lookup === lookup) this.lookups.delete(key);
    });
    return lookup;
  }

  /** Give a root an id, reusing the existing one so repeat loads don't pile up ids. */
  private register(root: string, info: Omit<RepoInfo, "id">): RepoInfo {
    const now = this.now();
    for (const [id, e] of this.byId) if (now - e.lastUsed >= this.idTtlMs) this.forget(id);
    let id = this.idByRoot.get(root);
    if (!id) {
      // Least recently used first: Map keeps insertion order, and every use moves an id to
      // the end (here and in find), so the first key is the one unused longest. A generous
      // cap; it only bounds memory.
      while (this.byId.size >= this.maxIds) this.forget(this.byId.keys().next().value!);
      id = randomUUID();
      this.idByRoot.set(root, id);
    }
    const full: RepoInfo = { ...info, id };
    this.byId.delete(id); // re-inserted below, at the end: most recently used
    this.byId.set(id, { info: full, root, lastUsed: now });
    return full;
  }

  private forget(id: string): void {
    const e = this.byId.get(id);
    this.byId.delete(id);
    if (e && this.idByRoot.get(e.root) === id) this.idByRoot.delete(e.root);
  }

  // ---------- GitHub clone cache ----------

  private get noHooksDir() {
    return path.join(this.policy.cacheDir, ".no-hooks");
  }
  private get emptyGitConfig() {
    return path.join(this.policy.cacheDir, ".empty-gitconfig");
  }

  /**
   * Prepare the cache folder once per process. Clones from an earlier run (or from another
   * process sharing the folder, e.g. the CLI next to the web app) are adopted, with their
   * size measured, so they count toward the disk cap and can be reused. Temporary folders
   * older than an hour are abandoned downloads and are removed; newer ones may belong to a
   * download still running elsewhere. Only names this code creates are touched, in case
   * REPO_CACHE_DIR points somewhere shared.
   *
   * Cache hits are keyed by folder name alone, so whoever can write in the cache folder
   * could plant a fake "clone". The folder is therefore created private (0700) and refused
   * unless it is a real folder (not a link) owned by this user; a folder we own with looser
   * permissions is tightened. Only entries owned by this user are adopted, and links never are.
   */
  private ensureCache(): Promise<void> {
    this.cacheReady ??= (async () => {
      const dir = this.policy.cacheDir;
      await fs.mkdir(dir, { recursive: true, mode: 0o700 });
      await this.checkCacheDir(dir);
      for (const name of await fs.readdir(dir)) {
        const full = path.join(dir, name);
        // lstat, not stat: a link named like a clone is neither followed nor adopted.
        const stat = await fs.lstat(full).catch(() => undefined);
        if (!stat?.isDirectory() || !this.ownedByUs(stat)) continue;
        if (/^\.tmp-/.test(name)) {
          if (this.now() - stat.mtimeMs > 60 * 60_000) await fs.rm(full, { recursive: true, force: true });
        } else if (/__[0-9a-f]{12}$/.test(name)) {
          this.clones.set(full, { dir: full, bytes: (await measure(full)).bytes, lastUsed: stat.mtimeMs });
        }
      }
      await fs.writeFile(this.emptyGitConfig, "");
      // The adopted clones may already be over the cap (it was lowered, or another process
      // filled the folder), so enforce it now rather than at the next download.
      await this.evict("");
    })();
    // A failed setup (e.g. an unwritable folder) is retried on the next request.
    this.cacheReady.catch(() => (this.cacheReady = undefined));
    return this.cacheReady;
  }

  /** Refuse a cache folder that someone other than this user could have prepared. */
  private async checkCacheDir(dir: string): Promise<void> {
    const stat = await fs.lstat(dir);
    const refuse = (why: string) =>
      new Error(`The clone cache folder ${dir} can't be used: ${why}. Set REPO_CACHE_DIR to a folder only this server's user can write to.`);
    if (stat.isSymbolicLink()) throw refuse("it is a link (or junction) to somewhere else");
    if (!stat.isDirectory()) throw refuse("it is not a folder");
    if (!this.ownedByUs(stat)) throw refuse("it belongs to another user");
    // Ours, but others may write to it (it existed before, or the umask widened mkdir's mode).
    if (this.uid !== undefined && (stat.mode & 0o077) !== 0) await fs.chmod(dir, 0o700);
  }

  /** True when this user owns the entry. Always true where there are no uids (Windows). */
  private ownedByUs(stat: Stats): boolean {
    return this.uid === undefined || stat.uid === this.uid;
  }

  private async checkout(owner: string, repo: string, branch: string, sha: string, signal?: AbortSignal): Promise<{ dir: string; sha: string }> {
    await this.ensureCache();
    const dir = cloneDir(this.policy.cacheDir, owner, repo, sha);
    const hit = this.clones.get(dir);
    if (hit) {
      // Check the folder is really still there (another process or a temp cleaner may have
      // removed it); if not, forget it and clone it again below.
      if (await exists(dir)) {
        hit.lastUsed = this.now();
        return { dir, sha };
      }
      this.clones.delete(dir);
    }
    // Two people loading the same repo at once share one download (including its wait for
    // a slot, since the download is registered before waiting).
    let download = this.inFlight.get(dir);
    if (!download) {
      // Note on the two commits: `dir` (the key for cache hits and for sharing a download)
      // is named from the commit the API reported. If the branch moves before git runs,
      // clone() stores the newer commit under its own name instead. That's still correct:
      // the next lookup (once the cached lookup expires) reports the newer commit and finds
      // that folder.
      const stop = new AbortController();
      const work = (async () => {
        await this.acquireCloneSlot(stop.signal);
        try {
          return await this.clone(owner, repo, branch, stop.signal);
        } finally {
          this.releaseCloneSlot();
        }
      })();
      const d: Download = { work, stop, followers: 0 };
      // Forget the download once it settles (unless an abandoned one was already replaced).
      // Its result reaches the followers through follow(); this branch only cleans up.
      work.finally(() => {
        if (this.inFlight.get(dir) === d) this.inFlight.delete(dir);
      }).catch(() => {});
      this.inFlight.set(dir, d);
      download = d;
    }
    return this.follow(download, dir, signal);
  }

  /**
   * Wait for a shared download on behalf of one request. If the request is cancelled, only
   * its own wait ends; the download carries on for anyone else waiting. When the last
   * follower leaves, the download is stopped: git is killed (or its wait for a slot is
   * dropped), so an abandoned request doesn't keep a slot busy until the clone times out.
   * A request without a signal (the CLI) never leaves, so its download always finishes.
   */
  private follow(d: Download, dir: string, signal?: AbortSignal): Promise<{ dir: string; sha: string }> {
    d.followers++;
    return new Promise((resolve, reject) => {
      let left = false;
      const leave = () => {
        if (left) return false;
        left = true;
        d.followers--;
        signal?.removeEventListener("abort", onAbort);
        return true;
      };
      const onAbort = () => {
        if (!leave()) return;
        reject(cancelledError());
        if (d.followers === 0) {
          // Unlist it first, so a new request for this repo starts a fresh download rather
          // than joining one that is being stopped.
          if (this.inFlight.get(dir) === d) this.inFlight.delete(dir);
          d.stop.abort();
        }
      };
      d.work.then(
        (v) => {
          if (leave()) resolve(v);
        },
        (e) => {
          if (leave()) reject(e);
        },
      );
      if (signal?.aborted) onAbort();
      else signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  /**
   * Wait for one of the maxConcurrentClones download slots. Waits up to cloneWaitMs, behind
   * at most maxQueuedClones others; beyond that, the person is told to try again (429)
   * rather than left waiting indefinitely. A stopped download leaves the queue at once.
   */
  private acquireCloneSlot(signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.reject(cancelledError());
    if (this.activeClones < this.policy.maxConcurrentClones) {
      this.activeClones++;
      return Promise.resolve();
    }
    const busy = () => new RepoError(429, "Other repositories are downloading. Try again in a moment.");
    if (this.waiting.length >= this.policy.maxQueuedClones) return Promise.reject(busy());
    return new Promise((resolve, reject) => {
      // Leave the queue however the wait ends: a slot, the time limit, or being stopped.
      const leave = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        const i = this.waiting.indexOf(take);
        if (i !== -1) this.waiting.splice(i, 1);
      };
      const take = () => {
        leave();
        resolve(); // the releasing download hands its slot straight over (activeClones unchanged)
      };
      const onAbort = () => {
        leave();
        reject(cancelledError());
      };
      // Not unref'd: a download waiting for a slot is real pending work, and the timer must
      // fire (with a 429) even if nothing else is keeping the process alive.
      const timer = setTimeout(() => {
        leave();
        reject(busy());
      }, this.policy.cloneWaitMs);
      signal.addEventListener("abort", onAbort, { once: true });
      this.waiting.push(take);
    });
  }

  private releaseCloneSlot(): void {
    const next = this.waiting.shift();
    if (next) next();
    else this.activeClones--;
  }

  private async clone(owner: string, repo: string, branch: string, cancel: AbortSignal): Promise<{ dir: string; sha: string }> {
    const cacheDir = this.policy.cacheDir;
    // Clone into a temporary name and rename at the end, so a half-finished clone is never used.
    const tmp = path.join(cacheDir, `.tmp-${randomUUID()}`);
    const env = this.gitEnv();
    const timeoutMs = this.policy.cloneTimeoutMs;
    const { maxRepoMb, maxRepoFiles } = this.policy;

    // One way to stop git, with the reason kept so the error says why.
    const stop = new AbortController();
    let stopped: StopReason | undefined;
    const halt = (why: StopReason) => {
      if (stop.signal.aborted) return;
      stopped = why;
      stop.abort();
    };
    // Everyone waiting for this download gave up (see follow).
    const onCancel = () => halt("cancelled");
    if (cancel.aborted) onCancel();
    else cancel.addEventListener("abort", onCancel, { once: true });

    // Disk watchdog: GitHub's reported size can be wrong or out of date, and the checkout
    // is often bigger than the compressed history. So the folder is measured while git runs
    // and git is stopped as soon as it passes twice the cap (the checkout plus a shallow
    // history) or the file limit, instead of finding out only once everything is on disk.
    // On a 1 GiB replica this is what keeps one oversized repo from filling the disk.
    //
    // Measuring walks the folder, so its cost grows with the file count. Two things keep it
    // bounded: the walk stops counting past the file limit (so it never lists more than
    // maxRepoFiles entries), and the next measurement waits at least twice as long as the
    // last one took. A repo of many tiny files then can't turn the watchdog into constant
    // disk traffic: at most about a third of the time is spent measuring.
    const diskLimit = 2 * maxRepoMb * MB;
    let watching = true;
    let timer: NodeJS.Timeout | undefined;
    const schedule = (ms: number) => {
      timer = setTimeout(() => void measureOnce(), ms);
      timer.unref(); // the clone itself keeps the process alive, not its watchdog
    };
    const measureOnce = async () => {
      const started = performance.now();
      // Files come and go while git works, so a failed walk is simply retried next time.
      const m = await measure(tmp, maxRepoFiles).catch(() => undefined);
      if (!watching) return; // git finished while this walk ran
      if (m && m.bytes > diskLimit) return halt("size");
      if (m && m.entries > maxRepoFiles) return halt("files");
      schedule(Math.max(this.watchIntervalMs, 2 * (performance.now() - started)));
    };
    schedule(this.watchIntervalMs);

    try {
      // The URL is built here from validated names, so it is always https://github.com.
      // "--" ends the options, and the branch was validated not to start with "-".
      try {
        await this.git(
          [
            ...safeGitConfig(this.noHooksDir),
            "clone", "--depth", "1", "--single-branch", "--no-tags", "--template=",
            "--branch", branch,
            "--", `https://github.com/${owner}/${repo}.git`, tmp,
          ],
          { env, timeoutMs, signal: stop.signal },
        );
      } finally {
        watching = false;
        clearTimeout(timer);
        cancel.removeEventListener("abort", onCancel);
      }
      if (stopped) throw stopError(stopped, owner, repo, this.policy);
      // The commit actually cloned (the branch may have moved since the API was asked).
      const sha = (await this.git([...safeGitConfig(this.noHooksDir), "rev-parse", "HEAD"], { cwd: tmp, env, timeoutMs })).trim();
      // History isn't needed (the tools skip .git anyway); dropping it saves most of the disk.
      await fs.rm(path.join(tmp, ".git"), { recursive: true, force: true });

      // The final check, on the checkout alone. It stops counting past the file limit too.
      const { bytes, entries } = await measure(tmp, maxRepoFiles);
      if (entries > maxRepoFiles) throw tooManyFilesError(owner, repo, maxRepoFiles);
      if (bytes > maxRepoMb * MB) {
        throw new RepoError(413, `${owner}/${repo} is ${Math.ceil(bytes / MB)} MB checked out; this server opens repositories up to ${maxRepoMb} MB.`);
      }

      const dir = cloneDir(cacheDir, owner, repo, /^[0-9a-f]{40}$/.test(sha) ? sha : "0".repeat(40));
      await fs.rename(tmp, dir).catch(async (e) => {
        // lstat, so a link with the clone's name is seen as a link, not as its target.
        const there = await fs.lstat(dir).catch(() => undefined);
        if (there?.isDirectory() && this.ownedByUs(there)) {
          // Already there (e.g. the branch moved onto a commit we have): keep the existing
          // one. `bytes` below was measured on the temp copy we just removed; the existing
          // folder is the same commit checked out the same way, so its size is the same.
          await fs.rm(tmp, { recursive: true, force: true });
          return;
        }
        if (!there) throw e;
        // Something that isn't one of our clones holds the name (a link, a file, another
        // user's folder): never serve it. Remove it and put the fresh clone there instead.
        // Removing a link removes only the link, never what it points to.
        await fs.rm(dir, { recursive: there.isDirectory(), force: true });
        await fs.rename(tmp, dir);
      });
      this.clones.set(dir, { dir, bytes, lastUsed: this.now() });
      await this.evict(dir);
      return { dir, sha };
    } catch (e) {
      await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
      if (e instanceof RepoError) throw e;
      // git stopped on purpose: report why (size, file count, nobody waiting), not the abort.
      if (stopped) throw stopError(stopped, owner, repo, this.policy);
      throw new RepoError(502, `Could not download ${owner}/${repo}: ${(e as Error).message}`);
    }
  }

  /** Remove least recently used clones until the cache fits, never the one just made. */
  private async evict(keep: string): Promise<void> {
    let total = [...this.clones.values()].reduce((n, c) => n + c.bytes, 0);
    const oldestFirst = [...this.clones.values()].sort((a, b) => a.lastUsed - b.lastUsed);
    for (const c of oldestFirst) {
      if (total <= this.policy.cacheMaxMb * MB) break;
      // Never evict the clone just made, one still downloading, or one a running question holds.
      if (c.dir === keep || this.inFlight.has(c.dir) || (this.holds.get(c.dir) ?? 0) > 0) continue;
      // Retire the clone and its id first, in the same synchronous step as the hold check
      // above, then delete. A lookup whose stat finishes during the delete then sees the id
      // is gone (find re-checks it), so nothing is handed a folder that is being removed.
      // The UI asks the person to load it again.
      this.clones.delete(c.dir);
      total -= c.bytes;
      const id = this.idByRoot.get(c.dir);
      if (id) this.forget(id);
      await fs.rm(c.dir, { recursive: true, force: true }).catch(() => {});
    }
  }

  /**
   * A minimal environment for git: no API keys, no user or system git config (so no
   * credential helpers, prompts or hooks from the machine), and the token, if any, as an
   * HTTP header scoped to https://github.com/.
   */
  private gitEnv(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {};
    for (const [k, v] of Object.entries(process.env)) if (PASS_THROUGH.has(k.toUpperCase())) env[k] = v;
    env.GIT_TERMINAL_PROMPT = "0";
    env.GCM_INTERACTIVE = "never";
    env.GIT_CONFIG_NOSYSTEM = "1";
    env.GIT_CONFIG_GLOBAL = this.emptyGitConfig;
    env.GIT_LFS_SKIP_SMUDGE = "1";
    if (this.opts.cloneToken && this.policy.allowPrivate) {
      const basic = Buffer.from(`x-access-token:${this.opts.cloneToken}`).toString("base64");
      env.GIT_CONFIG_COUNT = "1";
      env.GIT_CONFIG_KEY_0 = "http.https://github.com/.extraheader";
      env.GIT_CONFIG_VALUE_0 = `Authorization: Basic ${basic}`;
    }
    return env;
  }
}

/** Cache folder for one commit, e.g. octocat__hello-world__7fd1a60b01f9. */
function cloneDir(cacheDir: string, owner: string, repo: string, sha: string): string {
  return path.join(cacheDir, `${owner}__${repo}__${sha.slice(0, 12)}`.toLowerCase());
}

/** Why a clone was stopped before git finished. */
type StopReason = "size" | "files" | "cancelled";

function stopError(why: StopReason, owner: string, repo: string, policy: RepoPolicy): RepoError {
  if (why === "size") {
    return new RepoError(413, `${owner}/${repo} is bigger than this server allows (${policy.maxRepoMb} MB); the download was stopped.`);
  }
  if (why === "files") return tooManyFilesError(owner, repo, policy.maxRepoFiles);
  return cancelledError();
}

function tooManyFilesError(owner: string, repo: string, maxFiles: number): RepoError {
  return new RepoError(413, `${owner}/${repo} has more than ${maxFiles.toLocaleString("en-US")} files and folders; this server opens repositories up to that many.`);
}

/**
 * The person gave up waiting (closed the page or the request). 499 is the conventional
 * "client closed request" status; there is normally no one left to send it to.
 */
function cancelledError(): RepoError {
  return new RepoError(499, "Opening the codebase was cancelled.");
}

/** Map a GitHub API failure to something the person can act on, by its HTTP status. */
function githubError(e: unknown, name: string): RepoError {
  const status = e instanceof GitHubError ? e.status : undefined;
  if (status === 404) return new RepoError(404, `Repository not found: ${name}. Private repositories need a GITHUB_TOKEN that can read them.`);
  if (status === 401) return new RepoError(502, "GitHub rejected this server's GITHUB_TOKEN (it is invalid or has expired).");
  if (status === 403 || status === 429) return new RepoError(429, "GitHub refused the request (probably its rate limit). Try again later.");
  return new RepoError(502, (e as Error).message);
}

async function exists(p: string): Promise<boolean> {
  return fs.stat(p).then(
    () => true,
    () => false,
  );
}

/**
 * Bytes used by regular files under dir, and how many entries (files, folders, anything)
 * it holds. Symlinks are counted but not followed. The walk stops as soon as it has seen
 * more than maxEntries entries, so measuring a huge tree costs no more than measuring one
 * just over the limit; `entries > maxEntries` then means "too many", and `bytes` is partial.
 */
async function measure(dir: string, maxEntries = Infinity): Promise<{ bytes: number; entries: number }> {
  let bytes = 0;
  let entries = 0;
  // An explicit stack instead of recursion, so a very deep tree can't exhaust the call stack.
  const pending = [dir];
  while (pending.length) {
    const current = pending.pop()!;
    // opendir streams entries, so even one folder with millions of files is read only up
    // to the limit (leaving the loop early closes the handle).
    for await (const entry of await fs.opendir(current)) {
      if (++entries > maxEntries) return { bytes, entries };
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) pending.push(full);
      else if (entry.isFile()) bytes += (await fs.lstat(full)).size;
    }
  }
  return { bytes, entries };
}
