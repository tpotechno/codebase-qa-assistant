import path from "node:path";
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import express, { type Request, type Response, type NextFunction, type Express } from "express";
import { z } from "zod";
import type Anthropic from "@anthropic-ai/sdk";
import { runAgent } from "./agent.ts";
import { StaleHeadError, formatPrRef, parsePrRef, type GitHubClient, type PrRef, type PostReviewResult } from "./github.ts";
import { formatReviewMarkdown, inlineCommentBody, runReview, type Review, type ReviewOptions } from "./review.ts";
import type { ToolProvider } from "./tool-provider.ts";
import { RepoError, type RepoRegistry } from "./repos.ts";

/**
 * HTTP API behind the Angular UI.
 *
 *   GET  /api/config        what the UI needs to render (repo, model, whether posting is possible)
 *   POST /api/repo          opens a codebase to ask about (local folder or GitHub repo)
 *   POST /api/ask           streams an answer as Server-Sent Events
 *   POST /api/review        streams a PR review as Server-Sent Events
 *   POST /api/review/post   publishes a draft this server produced, by id, at most once
 *
 * The server holds the Anthropic and GitHub credentials, so it only answers same-origin
 * requests addressed to its own host names (see guardRequests) and, when hosted, only
 * signed-in, allowlisted users (see requireUser).
 */

export interface WebAppDeps {
  root: string;
  model: string;
  github: GitHubClient;
  /** True when a GitHub token is configured, so /api/review/post can work. */
  canPost: boolean;
  maxBudgetUsd: number;
  /**
   * Tool source for /api/ask; the caller owns its lifecycle. `repoId` is a chosen repo's id
   * from `repos` (already checked to exist); omitted means the server's own repository.
   */
  openTools: (repoId?: string) => Promise<ToolProvider>;
  /** Lets the person choose which codebase to ask about. Unset: only the built-in repo. */
  repos?: RepoRegistry;
  /**
   * How many reverse proxies sit in front of the app (Express's "trust proxy" hop count),
   * e.g. 1 behind Azure Container Apps ingress. Only used to tell anonymous visitors apart
   * for the /api/repo limit (req.ip then comes from X-Forwarded-For). Unset: req.ip is the
   * connecting address; behind a proxy that is the proxy, so anonymous visitors share one
   * limit (stricter, never looser). Signed-in users are always told apart by login.
   */
  trustProxyHops?: number;
  /** Opens (/api/repo) one visitor may have in progress at once. Default 2. */
  maxOpensPerVisitor?: number;
  /** MCP server the review agent connects to. */
  mcp: { url: string; token?: string };
  /** Hosts (host:port) the server answers to. Requests with any other Host are rejected. */
  allowedHosts: string[];
  /** Scripted demo: no model calls, a sample PR, nothing reaches GitHub. Shown in the UI. */
  demo?: boolean;
  /**
   * GitHub usernames (logins) allowed in, when hosted behind Azure Container Apps
   * authentication (Easy Auth). The platform signs the user in and passes their identity in
   * X-MS-CLIENT-PRINCIPAL, overwriting any a client sends. Every request except /healthz
   * must carry a GitHub login from this list; the display name is never trusted.
   * Unset means local use: no sign-in.
   */
  allowedUsers?: string[];
  /** Static Angular build to serve, if present. */
  staticDir?: string;
  /** Injectable for tests. */
  anthropic?: Pick<Anthropic, "messages">;
  reviewQuery?: ReviewOptions["queryFn"];
  maxConcurrentRuns?: number;
  /** Longest a single ask or review may run before it is cancelled. Default 10 minutes. */
  runTimeoutMs?: number;
  drafts?: DraftStore;
}

/**
 * Resolve with the work, or reject as soon as the signal aborts. The handler then finishes
 * (closing the response and freeing its slot) even if the work ignores the signal, e.g. a
 * tool that is stuck. The abandoned promise is left to settle on its own.
 */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(
      (v) => {
        signal.removeEventListener("abort", onAbort);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener("abort", onAbort);
        reject(e);
      },
    );
  });
}

const duration = (ms: number) =>
  ms >= 60_000 ? `${Math.round(ms / 60_000)} minutes` : `${Math.max(1, Math.round(ms / 1000))} seconds`;

const PREVIEW_CHARS = 600;
const preview = (s: string) => (s.length > PREVIEW_CHARS ? `${s.slice(0, PREVIEW_CHARS)}…` : s);

/**
 * Open an SSE response. Returns a typed sender and an AbortController that fires when the
 * browser disconnects or the run exceeds timeoutMs (so a stalled tool or stream can't hold
 * a concurrency slot forever).
 */
function openStream(req: Request, res: Response, timeoutMs: number) {
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  res.flushHeaders();
  const abort = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    abort.abort();
  }, timeoutMs);
  timer.unref();
  res.on("close", () => {
    clearTimeout(timer);
    if (!res.writableFinished) abort.abort();
  });
  const send = (event: string, data: unknown) => {
    if (!res.writableEnded) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
  /** Report a failure, unless the browser left (then there is no one to tell). */
  const fail = (e: unknown) => {
    if (timedOut) send("error", { message: `Stopped: no result after ${duration(timeoutMs)}. Try a narrower question or a smaller PR.` });
    else if (!abort.signal.aborted) send("error", { message: (e as Error).message });
  };
  const end = () => {
    clearTimeout(timer);
    if (!res.writableEnded) res.end();
  };
  return { send, fail, end, abort };
}

type Stream = ReturnType<typeof openStream>;

/**
 * Report a failure on an SSE route: on the stream if it opened, otherwise (opening it threw)
 * as a plain 500, if nothing was sent yet. The cause is logged, not shown.
 */
function failStream(res: Response, stream: Stream | undefined, e: unknown): void {
  if (stream) return stream.fail(e);
  console.error(`Could not open the response stream: ${(e as Error).message}`);
  if (!res.headersSent) res.status(500).json({ error: "Could not start the response." });
  else res.end();
}

/**
 * Cross-site protection for a server that spends money on the user's behalf:
 * - Host must be one of ours (blocks DNS rebinding).
 * - State-changing requests must be JSON (cross-site forms can't send it without a CORS
 *   preflight, which this server never approves) and, when the browser sends an Origin,
 *   it must be ours.
 */
function guardRequests(allowedHosts: string[]) {
  // Read on every request so a caller can add hosts after listening (e.g. on a random port).
  const isOurs = (h: string) => allowedHosts.some((a) => a.toLowerCase() === h.toLowerCase());
  return (req: Request, res: Response, next: NextFunction) => {
    if (!isOurs(req.headers.host ?? "")) {
      return res.status(403).json({ error: "Requests must be made to this server's own address." });
    }
    if (req.method !== "GET" && req.method !== "HEAD") {
      if (!req.is("application/json")) {
        return res.status(415).json({ error: "Send requests as JSON." });
      }
      const origin = req.headers.origin;
      if (origin) {
        let originHost = "";
        try {
          originHost = new URL(origin).host.toLowerCase();
        } catch {
          /* malformed origin */
        }
        if (!isOurs(originHost)) {
          return res.status(403).json({ error: "Requests from other sites are not allowed." });
        }
      }
    }
    next();
  };
}

/**
 * Admit only allowlisted GitHub users signed in by the hosting platform. The identity
 * headers are trustworthy only behind Container Apps authentication, which overwrites
 * them; the server refuses to listen publicly without an allowlist (see web-server.ts).
 */
function requireUser(allowed: string[]) {
  const ok = new Set(allowed.map((u) => u.toLowerCase()));
  return (req: Request, res: Response, next: NextFunction) => {
    const principal = readPrincipal(req);
    const displayName = req.get("x-ms-client-principal-name");
    if (!principal && !displayName) return res.status(401).json({ error: "Sign in to use this app." });

    const login = principal?.provider === "github" ? githubLogin(principal.claims) : undefined;
    if (!login || !ok.has(login.toLowerCase())) {
      const who = login ?? displayName ?? "This account";
      const body: Record<string, unknown> = { error: `${who} isn't allowed to use this app.` };
      if (!login) {
        // Types only, never values: enough to see which claim carries the login.
        body.claimTypes = principal?.claims.map((c) => c.typ) ?? [];
        console.error(`Sign-in denied: no GitHub login claim (provider ${principal?.provider ?? "unknown"}; claims: ${(body.claimTypes as string[]).join(", ") || "none"})`);
      }
      return res.status(403).json(body);
    }
    res.locals.user = login;
    next();
  };
}

interface Claim {
  typ: string;
  val: string;
}

/**
 * The identity Container Apps authentication attaches to each request (it overwrites any
 * copy a client sends): X-MS-CLIENT-PRINCIPAL is base64 JSON with the provider (auth_typ)
 * and the provider's claims.
 */
function readPrincipal(req: Request): { provider?: string; claims: Claim[] } | undefined {
  const encoded = req.get("x-ms-client-principal");
  if (!encoded) return undefined;
  try {
    const p = JSON.parse(Buffer.from(encoded, "base64").toString("utf8"));
    const claims: Claim[] = Array.isArray(p.claims)
      ? p.claims.filter((c: any) => typeof c?.typ === "string" && typeof c?.val === "string")
      : [];
    const provider = (req.get("x-ms-client-principal-idp") ?? p.auth_typ ?? p.identityProvider) as unknown;
    return { provider: typeof provider === "string" ? provider.toLowerCase() : undefined, claims };
  } catch {
    return { claims: [] };
  }
}

const GITHUB_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;

/**
 * The GitHub login (username) from the sign-in claims. Only claims GitHub derives from the
 * login itself are used. The display name, blog, bio and the like are not: any user can set
 * those to someone else's username.
 */
export function githubLogin(claims: Claim[]): string | undefined {
  const get = (typ: string) => claims.find((c) => c.typ === typ)?.val.trim();
  const fromUrl = (url: string | undefined, re: RegExp) => (url ? re.exec(url)?.[1] : undefined);
  const login =
    get("urn:github:login") ??
    fromUrl(get("urn:github:url"), /^https:\/\/api\.github\.com\/users\/([^/?#]+)$/) ??
    fromUrl(get("urn:github:html_url"), /^https:\/\/github\.com\/([^/?#]+)$/);
  return login && GITHUB_LOGIN.test(login) ? login : undefined;
}

/** Split a comma-separated environment value, trimming and dropping blanks. */
export function parseList(raw: string | undefined): string[] {
  return (raw ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Browser hardening for every response: no sniffing, no framing, no referrer to other sites.
 * The referrer policy is same-origin, not no-referrer: Azure Container Apps authentication
 * refuses a signed-in POST that carries no Referer (an empty 403 from its middleware), so
 * the app's own page must send one to the app. Other sites still receive none.
 */
function securityHeaders(_req: Request, res: Response, next: NextFunction) {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "same-origin");
  next();
}

/** Parse a TCP port from the environment: unset or blank means the fallback. */
export function parsePort(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 65_535) {
    throw new Error(`Port must be a whole number from 1 to 65535 (got "${raw}").`);
  }
  return n;
}

interface Draft {
  ref: PrRef;
  headSha: string;
  review: Review;
  createdAt: number;
  state: "ready" | "posting" | "posted";
  posted?: PostReviewResult;
}

/**
 * Reviews this server produced, kept briefly so they can be posted by id. Posting only
 * what the server generated means nothing else that can reach the API (a script, or an
 * injected page) can publish arbitrary text under the user's GitHub identity, and each
 * draft can be posted at most once.
 */
export class DraftStore {
  private readonly drafts = new Map<string, Draft>();

  constructor(
    private readonly ttlMs = 60 * 60_000,
    private readonly max = 20,
  ) {}

  add(ref: PrRef, headSha: string, review: Review): string {
    this.prune();
    // Evict the oldest drafts, but never one that is mid-post (its result must stay findable).
    for (const [id, d] of this.drafts) {
      if (this.drafts.size < this.max) break;
      if (d.state !== "posting") this.drafts.delete(id);
    }
    const id = randomUUID();
    this.drafts.set(id, { ref, headSha, review, createdAt: Date.now(), state: "ready" });
    return id;
  }

  get(id: string): Draft | undefined {
    this.prune();
    return this.drafts.get(id);
  }

  private prune(): void {
    const now = Date.now();
    for (const [id, d] of this.drafts) if (now - d.createdAt >= this.ttlMs) this.drafts.delete(id);
  }
}

// repoId: from /api/repo; omitted means the server's own repository.
const askBody = z.object({ question: z.string().trim().min(1).max(4_000), repoId: z.string().uuid().optional() });
const repoBody = z.object({ location: z.string().trim().min(1).max(500) });
const reviewBody = z.object({ pr: z.string().trim().min(1).max(300) });
const postBody = z.object({ draftId: z.string().uuid() });

const badRequest = (res: Response, error: z.ZodError | Error) =>
  res.status(400).json({
    error: error instanceof z.ZodError ? error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; ") : error.message,
  });

export function createWebApp(deps: WebAppDeps): Express {
  const app = express();
  app.disable("x-powered-by");
  // Only affects req.ip (and so the per-visitor limit below). The Host check reads the Host
  // header itself, so trusting X-Forwarded-Host here can't loosen it.
  if (deps.trustProxyHops) app.set("trust proxy", deps.trustProxyHops);
  app.use(securityHeaders);
  // Health checks come from the hosting platform by IP, so they are answered before the Host check.
  app.get("/healthz", (_req, res) => {
    res.json({ ok: true });
  });
  app.use(guardRequests(deps.allowedHosts));
  if (deps.allowedUsers?.length) app.use(requireUser(deps.allowedUsers));
  app.use(express.json({ limit: "256kb" }));

  const drafts = deps.drafts ?? new DraftStore();
  const runTimeoutMs = deps.runTimeoutMs ?? 10 * 60_000;
  let activeRuns = 0;
  const maxRuns = deps.maxConcurrentRuns ?? 2;
  const claimRun = (res: Response) => {
    if (activeRuns >= maxRuns) {
      res.status(429).json({ error: "Another request is still running. Wait for it to finish." });
      return false;
    }
    activeRuns++;
    return true;
  };

  app.get("/api/config", (_req, res) => {
    res.json({
      repoName: path.basename(deps.root),
      repoPath: deps.root,
      model: deps.model,
      canPost: deps.canPost,
      maxBudgetUsd: deps.maxBudgetUsd,
      demo: Boolean(deps.demo),
      user: (res.locals.user as string | undefined) ?? null,
      // What the codebase field may accept; both false means the UI hides it.
      repoChoice: deps.repos?.choice ?? { local: false, github: false },
    });
  });

  // Opens in progress per visitor: a signed-in login, or else the client address.
  const opening = new Map<string, number>();
  const maxOpens = deps.maxOpensPerVisitor ?? 2;
  let warnedUntrustedProxy = false; // see /api/repo: logged at most once per app

  // Open a codebase: validates the location against the server's policy and, for GitHub,
  // downloads it (which can take a while). The answer's id is sent with each question.
  app.post("/api/repo", async (req, res) => {
    if (!deps.repos) return res.status(403).json({ error: "This server only answers about its own repository." });
    const parsed = repoBody.safeParse(req.body);
    if (!parsed.success) return badRequest(res, parsed.error);

    // Per-visitor limit: the registry's download slots and queue are shared by everyone, so
    // one visitor asking for many repos at once can't take them all. Two (not one), so a
    // person who cancels and immediately retries isn't refused while the first request is
    // still winding down.
    // Logins and addresses are kept apart by prefix, so no login can ever share a bucket with
    // an address, whatever a future sign-in method allows in names. req.ip is undefined only
    // when the connection is already gone; those few requests share one bucket.
    const login = res.locals.user as string | undefined;
    const visitor = login ? `user:${login.toLowerCase()}` : `ip:${req.ip ?? "unknown"}`;
    // An anonymous request that came through a proxy (it carries X-Forwarded-For) while no
    // proxy is trusted: req.ip is then the proxy's address, so every anonymous visitor shares
    // this one limit. Say so once in the log, wherever the app runs (the demo server also
    // warns at startup; infra/main.bicep sets TRUST_PROXY_HOPS=1 for the demo).
    if (!login && !deps.trustProxyHops && req.headers["x-forwarded-for"] && !warnedUntrustedProxy) {
      warnedUntrustedProxy = true;
      console.error(
        "Warning: /api/repo requests arrive through a proxy (X-Forwarded-For) but TRUST_PROXY_HOPS is not set, " +
          "so all anonymous visitors share one limit on opening codebases. Set TRUST_PROXY_HOPS=1 behind Azure Container Apps ingress.",
      );
    }
    const mine = opening.get(visitor) ?? 0;
    if (mine >= maxOpens) {
      return res.status(429).json({ error: "You're already opening a codebase. Wait for it to finish." });
    }
    opening.set(visitor, mine + 1);

    // The person can give up (close the page, or pick another codebase). Then their wait
    // ends, and a download nobody else wants is stopped instead of holding a slot until it
    // times out. "close" also fires after a normal response; writableFinished tells them apart.
    const cancel = new AbortController();
    res.on("close", () => {
      if (!res.writableFinished) cancel.abort();
    });
    try {
      res.json(await deps.repos.resolve(parsed.data.location, { signal: cancel.signal }));
    } catch (e) {
      if (cancel.signal.aborted) return; // the person left: there's no one to answer
      // RepoErrors are written for the person; anything else is unexpected, so log it.
      if (e instanceof RepoError) return res.status(e.status).json({ error: e.message });
      console.error(`Opening a repository failed: ${(e as Error).message}`);
      res.status(500).json({ error: "Could not open that codebase." });
    } finally {
      const left = (opening.get(visitor) ?? 1) - 1;
      if (left > 0) opening.set(visitor, left);
      else opening.delete(visitor);
    }
  });

  app.post("/api/ask", async (req, res) => {
    const parsed = askBody.safeParse(req.body);
    if (!parsed.success) return badRequest(res, parsed.error);
    // Check the chosen repo before opening the stream, so an expired id is a plain 404. The
    // check also takes a hold for the whole run, so a download for someone else can't evict
    // its clone while this question is still reading it (released in finally, or below).
    const { repoId } = parsed.data;
    let chosen: Awaited<ReturnType<RepoRegistry["hold"]>>;
    try {
      chosen = repoId ? await deps.repos?.hold(repoId) : undefined;
    } catch (e) {
      // hold() only stats a folder, but if that ever throws, answer plainly rather than
      // leaving it to the framework's default error page. Nothing is held yet.
      console.error(`Checking the chosen codebase failed: ${(e as Error).message}`);
      return res.status(500).json({ error: "Could not check that codebase." });
    }
    if (repoId && !chosen) {
      return res.status(404).json({ error: "That codebase is no longer open. Load it again." });
    }
    if (!claimRun(res)) {
      chosen?.release();
      return;
    }

    // Everything after the run slot and the hold are taken is inside the try, opening the
    // stream included, so the finally always releases both, whatever throws.
    let stream: Stream | undefined;
    let tools: ToolProvider | undefined;
    try {
      stream = openStream(req, res, runTimeoutMs);
      const { send, abort } = stream;
      tools = await deps.openTools(repoId);
      const result = await untilAborted(runAgent(parsed.data.question, {
        repoLabel: (chosen?.info ?? deps.repos?.defaultRepo())?.label,
        model: deps.model,
        tools,
        client: deps.anthropic,
        signal: abort.signal,
        onText: (delta, turn) => send("text", { delta, turn }),
        onToolCall: (name, input, id) => send("tool_call", { id, name, input }),
        onToolResult: (id, r) => send("tool_result", { id, isError: r.isError, preview: preview(r.content) }),
      }), abort.signal);
      send("done", { answer: result.answer, turns: result.turns, toolCalls: result.toolCalls, usage: result.usage });
    } catch (e) {
      failStream(res, stream, e);
    } finally {
      await tools?.close().catch(() => {});
      chosen?.release(); // called on the object, as on the early return above
      stream?.end();
      activeRuns--; // released last, so the cap counts the MCP connection too
    }
  });

  app.post("/api/review", async (req, res) => {
    const parsed = reviewBody.safeParse(req.body);
    if (!parsed.success) return badRequest(res, parsed.error);
    let ref;
    try {
      ref = parsePrRef(parsed.data.pr);
    } catch (e) {
      return badRequest(res, e as Error);
    }
    if (!claimRun(res)) return;

    // As in /api/ask: the stream is opened inside the try, so the run slot is always freed.
    let stream: Stream | undefined;
    try {
      stream = openStream(req, res, runTimeoutMs);
      const { send, abort } = stream;
      // Read the PR first: validates it exists and pins the commit the review is based on.
      // fresh: start from the PR's current head, not a cached snapshot, or posting would be
      // refused as "new commits" for a review that really did see the latest code.
      const pr = await untilAborted(deps.github.getPr(ref, { fresh: true }), abort.signal);
      if (abort.signal.aborted) return; // the browser left while the PR was loading
      send("started", { pr: formatPrRef(ref), title: pr.title, url: pr.url, headSha: pr.headSha, files: pr.changedFiles });
      const result = await untilAborted(runReview(ref, {
        mcpUrl: deps.mcp.url,
        mcpToken: deps.mcp.token,
        model: deps.model,
        maxBudgetUsd: deps.maxBudgetUsd,
        abortController: abort,
        queryFn: deps.reviewQuery,
        onToolCall: (name, input) => send("tool_call", { name, input }),
      }), abort.signal);
      send("done", {
        review: result.review,
        draftId: drafts.add(ref, pr.headSha, result.review),
        costUsd: result.costUsd,
        turns: result.turns,
        durationMs: result.durationMs,
        headSha: pr.headSha,
      });
    } catch (e) {
      failStream(res, stream, e);
    } finally {
      stream?.end();
      activeRuns--;
    }
  });

  app.post("/api/review/post", async (req, res) => {
    if (!deps.canPost) {
      return res.status(403).json({ error: "Posting needs GITHUB_TOKEN in .env (Pull requests: read and write)." });
    }
    const parsed = postBody.safeParse(req.body);
    if (!parsed.success) return badRequest(res, parsed.error);

    const draft = drafts.get(parsed.data.draftId);
    if (!draft) {
      return res.status(404).json({ error: "This review is no longer available to post. Run the review again." });
    }
    if (draft.state === "posting") return res.status(409).json({ error: "This review is already being posted." });
    if (draft.state === "posted") {
      return res.status(409).json({ error: `This review was already posted: ${draft.posted!.url}` });
    }

    draft.state = "posting"; // claimed before any await, so a second request can't slip in
    try {
      const { ref, review, headSha } = draft;
      const r = await deps.github.postReview(
        ref,
        formatReviewMarkdown(ref, review, { includeInline: false }),
        review.comments.map((c) => ({ path: c.path, line: c.line, body: inlineCommentBody(c) })),
        { expectedHeadSha: headSha },
      );
      draft.state = "posted";
      draft.posted = r;
      res.json(r);
    } catch (e) {
      draft.state = "ready";
      res.status(e instanceof StaleHeadError ? 409 : 502).json({ error: (e as Error).message });
    }
  });

  app.use("/api", (_req, res) => res.status(404).json({ error: "Not found." }));

  // Serve the Angular build, with index.html as the fallback for client-side routes.
  if (deps.staticDir && fs.existsSync(path.join(deps.staticDir, "index.html"))) {
    app.use(express.static(deps.staticDir, { index: false, maxAge: "1h" }));
    app.get(/^(?!\/api\/).*/, (_req, res) => res.sendFile(path.join(deps.staticDir!, "index.html")));
  } else {
    app.get("/", (_req, res) =>
      res.type("text").send("The web UI isn't built yet. Run: npm run web:build, then restart npm run web."),
    );
  }

  return app;
}
