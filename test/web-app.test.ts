import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { DraftStore, createWebApp, parseList, parsePort } from "../src/web-app.ts";
import { startHttpServer } from "../src/mcp-server.ts";
import { GitHubClient } from "../src/github.ts";
import { mcpToolProvider } from "../src/tool-provider.ts";
import { RepoRegistry, repoPolicyFromEnv } from "../src/repos.ts";
import { HEAD_SHA, fakeGitHub, type FakeGitHub } from "./fixtures/fake-github.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** Fake Anthropic client whose stream() replays scripted turns, emitting text deltas. */
function fakeAnthropic(turns: any[]) {
  const next = () => {
    const t = turns.shift();
    if (!t) throw new Error("no scripted turn");
    return t;
  };
  return {
    messages: {
      create: async () => next(),
      stream: () => {
        const listeners: Array<(d: string) => void> = [];
        return {
          on(event: string, cb: (d: string) => void) {
            if (event === "text") listeners.push(cb);
            return this;
          },
          async finalMessage() {
            const msg = next();
            for (const b of msg.content) if (b.type === "text") for (const ch of b.text.match(/.{1,4}/gs) ?? []) listeners.forEach((l) => l(ch));
            return msg;
          },
        };
      },
    },
  };
}

const usage = { input_tokens: 5, output_tokens: 3 };
const review = {
  summary: "Drops the port default.",
  verdict: "minor_issues",
  comments: [{ path: "src/server.ts", line: 2, severity: "blocker", body: "Default to 3000 when PORT is unset." }],
};

function reviewQuery() {
  return () =>
    (async function* () {
      yield { type: "system", subtype: "init", mcp_servers: [{ name: "codebase-qa", status: "connected" }] };
      yield { type: "assistant", message: { content: [{ type: "tool_use", id: "a", name: "mcp__codebase-qa__get_pr_diff", input: { pr: "acme/widgets#7" } }] } };
      yield { type: "result", subtype: "success", is_error: false, total_cost_usd: 0.05, num_turns: 4, duration_ms: 9000, structured_output: review };
    })() as any;
}

let gh: FakeGitHub;
let mcp: Awaited<ReturnType<typeof startHttpServer>>;
let server: http.Server;
let base: string;
let anthropicTurns: any[];

async function startApp(overrides: Record<string, unknown> = {}) {
  const allowedHosts: string[] = [];
  const github = new GitHubClient({ token: "t", fetch: gh.fetch });
  const app = createWebApp({
    root,
    model: "test-model",
    github,
    canPost: true,
    maxBudgetUsd: 1,
    openTools: () => mcpToolProvider(mcp.url),
    mcp: { url: mcp.url },
    allowedHosts,
    anthropic: fakeAnthropic(anthropicTurns) as any,
    reviewQuery: reviewQuery(),
    ...overrides,
  });
  const s = await new Promise<http.Server>((r) => {
    const srv = app.listen(0, "127.0.0.1", () => r(srv));
  });
  const port = (s.address() as AddressInfo).port;
  allowedHosts.push(`127.0.0.1:${port}`, `localhost:${port}`);
  return { server: s, base: `http://127.0.0.1:${port}` };
}

before(async () => {
  gh = fakeGitHub();
  mcp = await startHttpServer({ root, port: 0, github: new GitHubClient({ fetch: gh.fetch }) });
  anthropicTurns = [];
  ({ server, base } = await startApp());
});
after(() => {
  server.close();
  mcp.server.close();
});

/** POST JSON and parse the SSE response into events. */
async function sse(pathname: string, body: unknown) {
  const res = await fetch(base + pathname, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  assert.match(res.headers.get("content-type") ?? "", /text\/event-stream/);
  const text = await res.text();
  return text
    .split("\n\n")
    .filter(Boolean)
    .map((frame) => {
      const event = /^event: (.*)$/m.exec(frame)![1];
      const data = JSON.parse(/^data: (.*)$/m.exec(frame)![1]);
      return { event, data };
    });
}

const postJson = (pathname: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(base + pathname, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });

test("GET /api/config describes the repo, model, and posting ability", async () => {
  const cfg = await (await fetch(`${base}/api/config`)).json();
  assert.equal(cfg.repoName, path.basename(root));
  assert.equal(cfg.model, "test-model");
  assert.equal(cfg.canPost, true);
  assert.equal(cfg.demo, false);
});

test("POST /api/ask streams tool calls, results, text by turn, and a final answer", async () => {
  anthropicTurns.push(
    { stop_reason: "tool_use", usage, content: [{ type: "text", text: "Checking the PR." }, { type: "tool_use", id: "t1", name: "get_pr", input: { pr: "acme/widgets#7" } }] },
    { stop_reason: "end_turn", usage, content: [{ type: "text", text: "It reads the port from PORT." }] },
  );
  const events = await sse("/api/ask", { question: "What does PR 7 change?" });
  const kinds = events.map((e) => e.event);
  assert.deepEqual([...new Set(kinds)], ["text", "tool_call", "tool_result", "done"]);

  const call = events.find((e) => e.event === "tool_call")!.data;
  const result = events.find((e) => e.event === "tool_result")!.data;
  assert.equal(call.name, "get_pr");
  assert.equal(result.id, call.id);
  assert.equal(result.isError, false);
  assert.match(result.preview, /Read port from environment/, "ask can use the PR tools through MCP");

  const turn2 = events.filter((e) => e.event === "text" && e.data.turn === 2).map((e) => e.data.delta).join("");
  assert.equal(turn2, "It reads the port from PORT.");
  const done = events.at(-1)!;
  assert.equal(done.data.answer, "It reads the port from PORT.");
  assert.equal(done.data.turns, 2);
});

test("POST /api/ask rejects an empty question", async () => {
  const res = await postJson("/api/ask", { question: "   " });
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /question/);
});

test("POST /api/review streams started, tool calls, and the structured review", async () => {
  const events = await sse("/api/review", { pr: "acme/widgets#7" });
  assert.deepEqual(events.map((e) => e.event), ["started", "tool_call", "done"]);
  assert.equal(events[0].data.headSha, HEAD_SHA);
  assert.equal(events[0].data.title, "Read port from environment");
  assert.equal(events[1].data.name, "get_pr_diff");
  assert.deepEqual(events[2].data.review, review);
  assert.equal(events[2].data.headSha, HEAD_SHA);
  assert.match(events[2].data.draftId, /^[0-9a-f-]{36}$/);
});

test("POST /api/review reports bad and missing PRs", async () => {
  const bad = await postJson("/api/review", { pr: "../..#1" });
  assert.equal(bad.status, 400);
  const missing = await sse("/api/review", { pr: "acme/widgets#99" });
  assert.equal(missing[0].event, "error");
  assert.match(missing[0].data.message, /GitHub 404/);
});

/** Run a review through the API and return the draft id the server issued. */
async function reviewDraftId(): Promise<string> {
  const events = await sse("/api/review", { pr: "acme/widgets#7" });
  return events.find((e) => e.event === "done")!.data.draftId;
}

test("POST /api/review/post publishes the server's draft as a COMMENT, exactly once", async () => {
  const draftId = await reviewDraftId();
  const res = await postJson("/api/review/post", { draftId });
  assert.equal(res.status, 200);
  const posted = await res.json();
  assert.equal(posted.inlineCount, 1);
  const sent = gh.requests.filter((r) => r.method === "POST").at(-1)!.body;
  assert.equal(sent.event, "COMMENT");
  assert.equal(sent.comments[0].body, "**blocker:** Default to 3000 when PORT is unset.");

  const again = await postJson("/api/review/post", { draftId });
  assert.equal(again.status, 409);
  assert.match((await again.json()).error, new RegExp(`already posted: ${posted.url.replace(/[.#]/g, "\\$&")}`));
});

test("two simultaneous posts of one draft publish once", async () => {
  const draftId = await reviewDraftId();
  const before = gh.requests.filter((r) => r.method === "POST").length;
  const [a, b] = await Promise.all([postJson("/api/review/post", { draftId }), postJson("/api/review/post", { draftId })]);
  assert.deepEqual([a.status, b.status].sort(), [200, 409]);
  assert.equal(gh.requests.filter((r) => r.method === "POST").length, before + 1);
});

test("only drafts the server produced can be posted; client-supplied review text is rejected", async () => {
  const unknown = await postJson("/api/review/post", { draftId: "00000000-0000-4000-8000-000000000000" });
  assert.equal(unknown.status, 404);
  const forged = await postJson("/api/review/post", { pr: "acme/widgets#7", headSha: HEAD_SHA, review });
  assert.equal(forged.status, 400);
});

test("posting refuses a stale commit (typed 409) and leaves the draft retryable; no token means 403", async () => {
  const drafts = new DraftStore();
  const app = await startApp({ drafts });
  try {
    const staleId = drafts.add({ owner: "acme", repo: "widgets", number: 7 }, "f".repeat(40), review as any);
    const post = () =>
      fetch(`${app.base}/api/review/post`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ draftId: staleId }) });
    const r1 = await post();
    assert.equal(r1.status, 409);
    assert.match((await r1.json()).error, /new commits since it was reviewed/);
    assert.equal((await post()).status, 409, "still refused for the same reason, not 'already posting'");
  } finally {
    app.server.close();
  }

  const noToken = await startApp({ canPost: false });
  try {
    const r = await fetch(`${noToken.base}/api/review/post`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ draftId: "00000000-0000-4000-8000-000000000000" }),
    });
    assert.equal(r.status, 403);
  } finally {
    noToken.server.close();
  }
});

test("DraftStore expires old drafts and keeps a bounded number", async () => {
  const ref = { owner: "acme", repo: "widgets", number: 7 };
  const expiring = new DraftStore(1);
  const id = expiring.add(ref, HEAD_SHA, review as any);
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(expiring.get(id), undefined);

  const bounded = new DraftStore(60_000, 3);
  const ids = Array.from({ length: 5 }, () => bounded.add(ref, HEAD_SHA, review as any));
  assert.equal(bounded.get(ids[0]), undefined, "oldest evicted");
  assert.ok(bounded.get(ids[4]));
});

test("a run that stalls is cancelled after the timeout and frees its slot", async () => {
  const hung = () =>
    (async function* () {
      yield { type: "system", subtype: "init", mcp_servers: [{ name: "codebase-qa", status: "connected" }] };
      await new Promise(() => {}); // never finishes
    })() as any;
  const app = await startApp({ runTimeoutMs: 150, reviewQuery: hung, maxConcurrentRuns: 1 });
  try {
    const run = async () => {
      const res = await fetch(`${app.base}/api/review`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ pr: "acme/widgets#7" }) });
      return res.text();
    };
    assert.match(await run(), /event: error\ndata: \{"message":"Stopped: no result after 1 seconds/);
    assert.match(await run(), /event: started/, "the slot was released, so a second run can start");
  } finally {
    app.server.close();
  }
});

test("each review fetches the PR fresh, even right after another", async () => {
  const prFetches = () => gh.requests.filter((r) => r.method === "GET" && /\/pulls\/7$/.test(r.path)).length;
  await sse("/api/review", { pr: "acme/widgets#7" });
  const before = prFetches();
  await sse("/api/review", { pr: "acme/widgets#7" });
  assert.equal(prFetches(), before + 1, "not served from the 60s cache");
});

test("DraftStore never evicts a draft that is being posted", () => {
  const ref = { owner: "acme", repo: "widgets", number: 7 };
  const store = new DraftStore(60_000, 2);
  const a = store.add(ref, HEAD_SHA, review as any);
  store.get(a)!.state = "posting";
  const b = store.add(ref, HEAD_SHA, review as any);
  const c = store.add(ref, HEAD_SHA, review as any);
  assert.ok(store.get(a), "mid-post draft kept");
  assert.equal(store.get(b), undefined, "oldest idle draft evicted instead");
  assert.ok(store.get(c));
});

test("parsePort accepts valid ports and rejects junk", () => {
  assert.equal(parsePort(undefined, 3334), 3334);
  assert.equal(parsePort(" ", 3334), 3334);
  assert.equal(parsePort("8080", 3334), 8080);
  for (const bad of ["abc", "0", "65536", "80.5", "-1"]) assert.throws(() => parsePort(bad, 3334), /1 to 65535/);
});

test("cross-site requests are rejected: foreign Origin, non-JSON body, foreign Host", async () => {
  const foreign = await postJson("/api/ask", { question: "hi" }, { Origin: "https://evil.example" });
  assert.equal(foreign.status, 403);

  const form = await fetch(`${base}/api/ask`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: "question=hi" });
  assert.equal(form.status, 415);

  const status = await new Promise<number>((resolve, reject) => {
    const u = new URL(`${base}/api/config`);
    http.get({ host: u.hostname, port: u.port, path: u.pathname, headers: { Host: "attacker.example:80" } }, (r) => {
      r.resume();
      resolve(r.statusCode!);
    }).on("error", reject);
  });
  assert.equal(status, 403);
});

test("/healthz answers platform probes from any Host; every response carries hardening headers", async () => {
  const probe = await new Promise<{ status: number; headers: http.IncomingHttpHeaders }>((resolve, reject) => {
    const u = new URL(`${base}/healthz`);
    http.get({ host: u.hostname, port: u.port, path: u.pathname, headers: { Host: "10.0.0.5:3335" } }, (r) => {
      r.resume();
      resolve({ status: r.statusCode!, headers: r.headers });
    }).on("error", reject);
  });
  assert.equal(probe.status, 200);
  assert.equal(probe.headers["x-content-type-options"], "nosniff");

  const cfg = await fetch(`${base}/api/config`);
  assert.equal(cfg.headers.get("x-frame-options"), "DENY");
  // same-origin, never no-referrer: Container Apps sign-in rejects signed-in POSTs without a Referer.
  assert.equal(cfg.headers.get("referrer-policy"), "same-origin");
});

test("hosted mode admits only allowlisted GitHub logins signed in by the platform", async () => {
  const hosted = await startApp({ allowedUsers: ["tpotechno"] });
  // What Container Apps sends: the display name in -NAME, the provider's claims in the encoded principal.
  const principal = (auth_typ: string, claims: Array<[string, string]>) =>
    Buffer.from(JSON.stringify({ auth_typ, claims: claims.map(([typ, val]) => ({ typ, val })) })).toString("base64");
  const signedIn = (name: string, encoded: string) => ({ "X-MS-CLIENT-PRINCIPAL-NAME": name, "X-MS-CLIENT-PRINCIPAL": encoded });
  try {
    const get = (headers: Record<string, string> = {}) => fetch(`${hosted.base}/api/config`, { headers });
    assert.equal((await get()).status, 401, "no identity: not signed in");

    const owner = await get(signedIn("Todd Oppel", principal("github", [["urn:github:login", "TPOtechno"], ["urn:github:name", "Todd Oppel"]])));
    assert.equal(owner.status, 200, "matched on the login, case-insensitively, not the display name");
    assert.equal((await owner.json()).user, "TPOtechno");

    const viaUrl = await get(signedIn("Todd Oppel", principal("github", [["urn:github:url", "https://api.github.com/users/tpotechno"]])));
    assert.equal(viaUrl.status, 200, "login taken from the API URL claim when there is no login claim");

    const impostor = await get(signedIn("tpotechno", principal("github", [["urn:github:login", "mallory"], ["urn:github:name", "tpotechno"]])));
    assert.equal(impostor.status, 403, "a display name set to the owner's username does not get in");
    assert.match((await impostor.json()).error, /^mallory isn't allowed/);

    const blogOnly = await get(signedIn("Todd Oppel", principal("github", [["urn:github:blog", "https://github.com/tpotechno"]])));
    assert.equal(blogOnly.status, 403, "user-editable claims are never used");
    assert.deepEqual((await blogOnly.json()).claimTypes, ["urn:github:blog"], "a denial without a login lists claim types (not values)");

    assert.equal((await get(signedIn("tpotechno", principal("aad", [["urn:github:login", "tpotechno"]])))).status, 403, "wrong provider");
    assert.equal((await get({ "X-MS-CLIENT-PRINCIPAL-NAME": "tpotechno" })).status, 403, "a name alone is not an identity");
    assert.equal((await get(signedIn("tpotechno", "not base64 json"))).status, 403);
    assert.equal((await get(signedIn("x", principal("github", [["urn:github:login", "bad/../login"]])))).status, 403, "malformed login");

    const anon = await fetch(`${hosted.base}/api/ask`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ question: "hi" }) });
    assert.equal(anon.status, 401, "API calls are gated too");
    assert.equal((await fetch(`${hosted.base}/healthz`)).status, 200, "probes need no sign-in");
  } finally {
    hosted.server.close();
  }
  const local = await (await fetch(`${base}/api/config`)).json();
  assert.equal(local.user, null, "local use has no sign-in");
});

test("parseList trims and drops blanks", () => {
  assert.deepEqual(parseList(" a, b ,,c "), ["a", "b", "c"]);
  assert.deepEqual(parseList(undefined), []);
});

test("POST /api/repo opens a folder, and /api/ask with its id answers from that folder", async (t) => {
  // A small second codebase, plus a registry and an MCP server that serves it by id.
  const other = await fs.mkdtemp(path.join(os.tmpdir(), "cqa-web-other-"));
  t.after(() => fs.rm(other, { recursive: true, force: true }));
  await fs.writeFile(path.join(other, "hello.ts"), "export const greeting = 'from the other repo';\n");
  const repos = new RepoRegistry({
    defaultRoot: root,
    policy: { ...repoPolicyFromEnv("local", {}), cacheDir: path.join(other, ".cache") },
    github: new GitHubClient({ fetch: gh.fetch }),
  });
  const m = await startHttpServer({ root, port: 0, rootFor: (id) => repos.rootFor(id) });
  t.after(() => new Promise((r) => m.server.close(r)));
  const app = await startApp({ repos, openTools: (id?: string) => mcpToolProvider(id ? `${m.url}/${id}` : m.url) });
  t.after(() => new Promise((r) => app.server.close(r)));
  const post = (p: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(app.base + p, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });

  const cfg = await (await fetch(`${app.base}/api/config`)).json();
  assert.deepEqual(cfg.repoChoice, { local: true, github: true });

  const opened = await post("/api/repo", { location: other });
  assert.equal(opened.status, 200);
  const repo = await opened.json();
  assert.equal(repo.kind, "local");
  assert.equal(repo.name, path.basename(other));

  anthropicTurns.push(
    { stop_reason: "tool_use", usage, content: [{ type: "tool_use", id: "s1", name: "search_code", input: { query: "greeting" } }] },
    { stop_reason: "end_turn", usage, content: [{ type: "text", text: "It greets." }] },
  );
  const res = await post("/api/ask", { question: "What does it say?", repoId: repo.id });
  const text = await res.text();
  assert.match(text, /hello\.ts:1/, "the tools searched the chosen folder");
  assert.match(text, /"answer":"It greets\."/);

  // Refusals: bad input, a missing folder, an unknown id, and a cross-site request.
  assert.equal((await post("/api/repo", { location: "" })).status, 400);
  assert.equal((await post("/api/repo", { location: "not a location" })).status, 400);
  assert.equal((await post("/api/repo", { location: path.join(other, "missing") })).status, 404);
  assert.equal((await post("/api/ask", { question: "hi", repoId: "00000000-0000-4000-8000-000000000000" })).status, 404);
  assert.equal((await post("/api/repo", { location: other }, { Origin: "https://evil.example" })).status, 403);
});

test("without a registry, only the built-in repo is offered", async () => {
  const cfg = await (await fetch(`${base}/api/config`)).json();
  assert.deepEqual(cfg.repoChoice, { local: false, github: false });
  assert.equal((await postJson("/api/repo", { location: "acme/widgets" })).status, 403);
});

test("an unexpected failure opening a repo is a plain 500 that doesn't leak details", async (t) => {
  const broken = {
    choice: { local: true, github: true },
    resolve: async () => {
      throw new Error("EACCES: permission denied, mkdir '/secret/cache'");
    },
    lookup: () => undefined,
    defaultRepo: () => ({ id: null, name: "x", label: "x", kind: "builtin" }),
  } as unknown as RepoRegistry;
  const app = await startApp({ repos: broken });
  t.after(() => new Promise((r) => app.server.close(r)));
  const res = await fetch(`${app.base}/api/repo`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ location: "acme/widgets" }) });
  assert.equal(res.status, 500);
  assert.deepEqual(await res.json(), { error: "Could not open that codebase." });
});

test("/api/ask holds the chosen codebase for the run and releases it afterwards", async (t) => {
  const other = await fs.mkdtemp(path.join(os.tmpdir(), "cqa-web-hold-"));
  t.after(() => fs.rm(other, { recursive: true, force: true }));
  await fs.writeFile(path.join(other, "a.ts"), "export const a = 1;\n");
  const repos = new RepoRegistry({
    defaultRoot: root,
    policy: { ...repoPolicyFromEnv("local", {}), cacheDir: path.join(other, ".cache") },
    github: new GitHubClient({ fetch: gh.fetch }),
  });
  // Count holds and releases around the real implementation.
  let held = 0;
  let released = 0;
  const realHold = repos.hold.bind(repos);
  repos.hold = async (id: string) => {
    const found = await realHold(id);
    if (!found) return undefined;
    held++;
    return {
      ...found,
      release: () => {
        released++;
        found.release();
      },
    };
  };
  const m = await startHttpServer({ root, port: 0, rootFor: (id) => repos.rootFor(id) });
  t.after(() => new Promise((r) => m.server.close(r)));
  const app = await startApp({ repos, openTools: (id?: string) => mcpToolProvider(id ? `${m.url}/${id}` : m.url) });
  t.after(() => new Promise((r) => app.server.close(r)));
  const post = (p: string, body: unknown) =>
    fetch(app.base + p, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

  const repo = await (await post("/api/repo", { location: other })).json();
  // One run that succeeds and one whose model call fails: both must release.
  anthropicTurns.push({ stop_reason: "end_turn", usage, content: [{ type: "text", text: "ok" }] });
  await (await post("/api/ask", { question: "q", repoId: repo.id })).text();
  await (await post("/api/ask", { question: "q", repoId: repo.id })).text(); // no scripted turn left: errors
  assert.equal(held, 2);
  assert.equal(released, 2);
});

// ---------- third review: per-visitor limit and cancelling /api/repo ----------

/** Wait (briefly) until cond() is true. */
async function until(cond: () => boolean, ms = 2_000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 5));
  }
}

/**
 * A registry whose opens wait until open() is called (or the request is cancelled), so
 * tests can hold several /api/repo requests in progress. Records each request's signal.
 */
function gatedRepos() {
  const signals: AbortSignal[] = [];
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const repos = {
    choice: { local: true, github: true },
    resolve: async (_location: string, o: { signal?: AbortSignal } = {}) => {
      signals.push(o.signal!);
      await new Promise<void>((resolve, reject) => {
        gate.then(resolve);
        o.signal?.addEventListener("abort", () => reject(new Error("cancelled")));
      });
      return { id: "00000000-0000-4000-8000-000000000001", name: "x", label: "x", kind: "local" };
    },
    hold: async () => undefined,
    defaultRepo: () => ({ id: null, name: "x", label: "x", kind: "builtin" }),
  } as unknown as RepoRegistry;
  return { repos, signals, open: () => release() };
}

const openRepo = (base: string, headers: Record<string, string> = {}, signal?: AbortSignal) =>
  fetch(`${base}/api/repo`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify({ location: "acme/widgets" }),
    signal,
  });

test("/api/repo limits how many opens one visitor can have in progress", async (t) => {
  const g = gatedRepos();
  const app = await startApp({ repos: g.repos, maxOpensPerVisitor: 1 });
  t.after(() => new Promise((r) => app.server.close(r)));

  const first = openRepo(app.base);
  await until(() => g.signals.length === 1);
  const second = await openRepo(app.base);
  assert.equal(second.status, 429);
  assert.match((await second.json()).error, /already opening a codebase/);
  // Without trustProxyHops, a client-supplied X-Forwarded-For can't dodge the limit.
  assert.equal((await openRepo(app.base, { "X-Forwarded-For": "198.51.100.9" })).status, 429);

  g.open();
  assert.equal((await first).status, 200);
  // The finished open frees the visitor's place.
  assert.equal((await openRepo(app.base)).status, 200);
});

test("/api/repo tells visitors apart by forwarded address only when told to trust the proxy", async (t) => {
  const g = gatedRepos();
  const app = await startApp({ repos: g.repos, maxOpensPerVisitor: 1, trustProxyHops: 1 });
  t.after(() => new Promise((r) => app.server.close(r)));

  const a = openRepo(app.base, { "X-Forwarded-For": "203.0.113.1" });
  const b = openRepo(app.base, { "X-Forwarded-For": "203.0.113.2" });
  await until(() => g.signals.length === 2); // two visitors, one open each: both accepted
  assert.equal((await openRepo(app.base, { "X-Forwarded-For": "203.0.113.1" })).status, 429);
  g.open();
  assert.equal((await a).status, 200);
  assert.equal((await b).status, 200);
});

test("closing the page cancels its open and frees the visitor's place", async (t) => {
  const g = gatedRepos();
  const app = await startApp({ repos: g.repos, maxOpensPerVisitor: 1 });
  t.after(() => new Promise((r) => app.server.close(r)));

  const leave = new AbortController();
  const abandoned = openRepo(app.base, {}, leave.signal).catch(() => undefined);
  await until(() => g.signals.length === 1);
  assert.equal(g.signals[0].aborted, false);
  leave.abort(); // the browser goes away mid-download
  await until(() => g.signals[0].aborted);
  await abandoned;

  // The cancelled open no longer counts against the visitor.
  const next = openRepo(app.base);
  await until(() => g.signals.length === 2);
  g.open();
  assert.equal((await next).status, 200);
});

test("if opening the answer stream fails, the run slot and the codebase hold are still released", async (t) => {
  const other = await fs.mkdtemp(path.join(os.tmpdir(), "cqa-web-stream-"));
  t.after(() => fs.rm(other, { recursive: true, force: true }));
  const repos = new RepoRegistry({
    defaultRoot: root,
    policy: { ...repoPolicyFromEnv("local", {}), cacheDir: path.join(other, ".cache") },
    github: new GitHubClient({ fetch: gh.fetch }),
  });
  let released = 0;
  const realHold = repos.hold.bind(repos);
  repos.hold = async (id: string) => {
    const found = await realHold(id);
    return found && { ...found, release: () => (released++, found.release()) };
  };
  // One run at a time, so a leaked slot would turn the next question into a 429.
  const app = await startApp({ repos, maxConcurrentRuns: 1 });
  t.after(() => new Promise((r) => app.server.close(r)));
  const post = (p: string, body: unknown) =>
    fetch(app.base + p, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const repo = await (await post("/api/repo", { location: other })).json();

  // Make the next SSE writeHead throw, as a broken socket or a header bug could.
  const original = http.ServerResponse.prototype.writeHead;
  let armed = true;
  http.ServerResponse.prototype.writeHead = function (this: http.ServerResponse, ...args: unknown[]) {
    if (armed && args[0] === 200 && JSON.stringify(args[1] ?? "").includes("text/event-stream")) {
      armed = false;
      throw new Error("writeHead failed");
    }
    return (original as (...a: unknown[]) => http.ServerResponse).apply(this, args);
  } as typeof original;
  t.after(() => (http.ServerResponse.prototype.writeHead = original));

  const failed = await post("/api/ask", { question: "q", repoId: repo.id });
  assert.equal(failed.status, 500);
  assert.deepEqual(await failed.json(), { error: "Could not start the response." });
  assert.equal(released, 1, "the hold was released");

  // The slot was freed too: the next question runs.
  anthropicTurns.push({ stop_reason: "end_turn", usage, content: [{ type: "text", text: "ok" }] });
  const next = await post("/api/ask", { question: "q", repoId: repo.id });
  assert.equal(next.status, 200);
  assert.match(await next.text(), /"answer":"ok"/);
  assert.equal(released, 2);
});

// ---------- fifth review: /api/ask's hold, and visitor keys ----------

test("/api/ask releases the hold when the run limit refuses it, and answers 500 if checking fails", async (t) => {
  let held = 0;
  let released = 0;
  const repos = {
    choice: { local: true, github: true },
    hold: async (id: string) => {
      if (id === "00000000-0000-4000-8000-00000000000e") throw new Error("EIO: i/o error, stat");
      held++;
      return { root, info: { id, name: "x", label: "x", kind: "local" }, release: () => released++ };
    },
    defaultRepo: () => ({ id: null, name: "x", label: "x", kind: "builtin" }),
  } as unknown as RepoRegistry;
  // No runs allowed, so every question is refused by the run limit after the hold is taken.
  const app = await startApp({ repos, maxConcurrentRuns: 0 });
  t.after(() => new Promise((r) => app.server.close(r)));
  const ask = (repoId: string) =>
    fetch(`${app.base}/api/ask`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ question: "q", repoId }) });

  const busy = await ask("00000000-0000-4000-8000-000000000001");
  assert.equal(busy.status, 429);
  assert.equal(held, 1);
  assert.equal(released, 1, "the refused run released its hold");

  const broken = await ask("00000000-0000-4000-8000-00000000000e");
  assert.equal(broken.status, 500);
  assert.deepEqual(await broken.json(), { error: "Could not check that codebase." });
  assert.equal(released, 1, "nothing was held, so nothing to release");
});

test("signed-in users get their own /api/repo limit, separate from addresses", async (t) => {
  const g = gatedRepos();
  const principal = (login: string) =>
    Buffer.from(JSON.stringify({ auth_typ: "github", claims: [{ typ: "urn:github:login", val: login }] })).toString("base64");
  const app = await startApp({ repos: g.repos, maxOpensPerVisitor: 1, allowedUsers: ["ann", "bob"] });
  t.after(() => new Promise((r) => app.server.close(r)));
  const as = (login: string) => ({ "X-MS-CLIENT-PRINCIPAL": principal(login) });

  const ann = openRepo(app.base, as("ann"));
  const bob = openRepo(app.base, as("bob")); // same address, different user: not blocked
  await until(() => g.signals.length === 2);
  const annAgain = await openRepo(app.base, as("ANN")); // logins are case-insensitive
  assert.equal(annAgain.status, 429);
  g.open();
  assert.equal((await ann).status, 200);
  assert.equal((await bob).status, 200);
});

test("a proxied anonymous /api/repo request without TRUST_PROXY_HOPS logs one warning", async (t) => {
  const logged: string[] = [];
  const realError = console.error;
  console.error = (...args: unknown[]) => void logged.push(args.map(String).join(" "));
  t.after(() => (console.error = realError));
  const warnings = () => logged.filter((l) => /TRUST_PROXY_HOPS is not set/.test(l)).length;

  const g = gatedRepos();
  g.open(); // opens finish at once
  const untrusted = await startApp({ repos: g.repos });
  t.after(() => new Promise((r) => untrusted.server.close(r)));
  assert.equal((await openRepo(untrusted.base)).status, 200);
  assert.equal(warnings(), 0, "a direct request (no proxy) says nothing");
  await openRepo(untrusted.base, { "X-Forwarded-For": "203.0.113.7" });
  await openRepo(untrusted.base, { "X-Forwarded-For": "203.0.113.8" });
  assert.equal(warnings(), 1, "warned once, not per request");

  const trusted = await startApp({ repos: g.repos, trustProxyHops: 1 });
  t.after(() => new Promise((r) => trusted.server.close(r)));
  await openRepo(trusted.base, { "X-Forwarded-For": "203.0.113.9" });
  assert.equal(warnings(), 1, "no warning when the proxy is trusted");
});
