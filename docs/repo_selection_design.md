# Choosing a Codebase: Design

Codebase Q&A and PR Review Assistant, Phase 6

| | |
|---|---|
| Author | Todd Oppel |
| Repository | github.com/tpotechno/codebase-qa-assistant |
| Version | 0.7.0 (Phase 6) |
| Date | November 26, 2026 |
| Status | In review (PR #11); 143 server tests (4 skipped on Windows) and 25 Angular tests passing; all five AI reviews' findings are addressed (section 8) |

PDF version: [repo_selection_design.pdf](repo_selection_design.pdf) · Plan: [repo_selection_plan.md](repo_selection_plan.md) · Earlier phases: [mcp_server_design.md](mcp_server_design.md), [web_ui_design.md](web_ui_design.md), [azure_design.md](azure_design.md)

## 1. Summary

Until now the assistant could only answer questions about one repository, fixed when the server started: `REPO_PATH` locally, and its own source in the demo and on Azure. Phase 6 lets the person choose. A **Codebase** field above the question accepts either of these:

- a folder path, such as `C:\source\repos\my-app`;
- a GitHub repository, as `owner/repo`, `owner/repo@branch` or a github.com URL.

The server checks the location against its policy. A GitHub repository is shallow-cloned into a size-capped cache. The chosen root then goes to the same read-only tools as before. The command line gets the same choice with `npm run ask -- --repo <location> "question"`.

The tools didn't change at all. `search_code`, `read_file` and `search_docs` keep their names, inputs and schemas, and they still can't name a root. The person picks the repository, never the model.

## 2. Why

- **Usefulness.** An assistant that only explains itself is a demo, not a tool. This was the top item on the roadmap ("clone a chosen repository on demand", "multi-repo support").
- **The hosted apps.** The private app could only answer about the source baked into its image. It can now open any repository its GitHub token can read.
- **The public demo.** Visitors can watch the real tools run on a repository of their choosing. The model stays scripted, so the demo still costs nothing and needs no key.

### Goals

- Open a local folder or a GitHub repository from the UI and the CLI.
- Leave the tool contracts and the MCP server's `/mcp` endpoint unchanged.
- Treat every cloned repository as hostile input.
- Keep disk use bounded on small Container Apps replicas.
- Add no new npm dependencies.

### Non-goals (this phase)

- **The PR reviewer.** It still looks up surrounding code in the server's own repository.
- **A shared clone cache across replicas.** The apps still run one replica.
- **Hosts other than GitHub**, such as GitLab or Azure DevOps.

## 3. What was built

### Components

| File | Responsibility |
|---|---|
| `src/repos.ts` | New. `parseLocation` decides what was typed. `repoPolicyFromEnv` sets the per-mode policy. `RepoRegistry` resolves a location to a confined root and a server-issued id. It also holds the clone cache: defensive `git` calls, size checks, de-duplicated downloads and least-recently-used eviction. |
| `src/tools.ts` | `safeResolveReal`: the containment check repeated on real paths, so a symlink or junction can't lead outside the root. `read_file` uses it. |
| `src/mcp-server.ts` | `startHttpServer` takes an optional `rootFor(id)` and serves `POST /mcp/<id>` with the tools confined to that root. Bearer auth runs first. `/mcp` is unchanged. |
| `src/github.ts` | Two read-only calls: `getRepo` (size, default branch, visibility) and `getCommitSha`. |
| `src/web-app.ts` | `POST /api/repo`. `/api/ask` accepts an optional `repoId`. `/api/config` reports `repoChoice`. |
| `src/agent.ts` | Optional `repoLabel`, added to the system prompt so answers can name the codebase. |
| `src/index.ts`, `src/ask-cli-lib.ts` | `--repo <location>` for the CLI (parsed by `parseAskArgs`), with in-process tools confined to the chosen root. |
| `scripts/demo-server.ts`, `scripts/demo-model.ts` | Demo-mode registry. `demo-model.ts` holds the stateless scripted model and the generic tour for any repository, kept apart so tests can import it. |
| `web/src/app/repo-picker/` | New component: the Codebase field, Open/Cancel, status line and errors. |
| `Dockerfile` | Installs `git` and `ca-certificates`, and sets `REPO_CACHE_DIR=/tmp/codebase-qa-repos`. |

### API

| Endpoint | JSON body | Response |
|---|---|---|
| `POST /api/repo` | `location` (at most 500 characters) | `{ id, name, label, kind, sha?, url? }`. Refusals: 400 for unreadable input, 403 when not allowed here, 404 when not found, 413 when too large, 429 when another download is running or GitHub is rate-limiting, 502 when the download fails. |
| `POST /api/ask` | `question`, optional `repoId` | As before. 404 before any streaming if the id is unknown or expired. |
| `GET /api/config` | — | Adds `repoChoice: { local, github }`. Both false hides the field. |

## 4. How it works

### From what was typed to a root

1. **Parse.**
   - A github.com URL or `owner/repo[@ref]` means GitHub.
   - An absolute path means a folder. Windows "Copy as path" quotes are accepted.
   - Anything else is refused with an example of each form, because "relative to what?" has no good answer on a server.
   - Owner, repo and branch are checked against strict patterns. A branch may not start with `-`, so git can never read it as an option.
2. **Check policy.** Local folders are real-pathed first, so a symlink or junction can't get around `REPO_ALLOWED_ROOTS`. GitHub repositories are looked up through the API before anything is downloaded:
   - private ones are refused where they aren't allowed;
   - oversized ones are refused using GitHub's reported size;
   - the branch is resolved to a commit.
3. **Clone, or reuse.** The cache folder is named `owner__repo__<12-char sha>`, so a repeat visit is instant until the branch moves. Two requests for the same repository share one download.
4. **Register.** The root gets a random UUID, reused if the same root is opened again, with a 6-hour idle expiry. The browser sends only this id, never a path.
5. **Serve.** `/api/ask` checks the id, then opens an MCP client at `/mcp/<id>`. The MCP server looks the root up through the registry and builds its usual stateless server for that root.

### Cloning untrusted repositories

A cloned repository is code written by someone else. The clone is set up so that nothing inside it runs, and nothing in it points outside it:

| Measure | Why |
|---|---|
| `execFile("git", args)`, no shell | Nothing typed can become shell syntax. |
| URL built from validated names, always `https://github.com/...`; `--` before the URL | No `ext::` or file transports, and no option injection. |
| `-c protocol.allow=never -c protocol.https.allow=always` | Submodules or redirects can't switch transport. |
| `--depth 1 --single-branch --no-tags`, no submodules | Smallest possible download. |
| `-c core.symlinks=false` | Symlinks are checked out as plain text files. |
| `--template=`, `core.hooksPath` pointed at a missing folder, `core.fsmonitor=false` | No hook or monitor program runs. |
| `GIT_CONFIG_GLOBAL` set to an empty file, `GIT_CONFIG_NOSYSTEM=1`, `GIT_TERMINAL_PROMPT=0` | The machine's credential helpers, aliases and prompts are ignored. |
| An allowlisted environment (PATH, temp folders, proxies) | git never sees the Anthropic key, the GitHub token variable or anything else. |
| Token as `http.https://github.com/.extraheader`, set through `GIT_CONFIG_*` variables | The token is never in a URL, an argument or a log, and it goes only to github.com. |
| `.git` deleted after reading `HEAD` | Saves most of the disk. The tools skip `.git` anyway. |
| A disk watchdog measures the folder while git runs (every second, backing off to twice the last measurement's time), and stops git once it passes twice the size cap or the file limit | GitHub's size figure can be wrong or stale, so an oversized repo is stopped before it fills a small replica's disk. The walk stops counting at the file limit, so a repo of many tiny files can't make measuring itself expensive. |
| A file limit (`REPO_MAX_FILES`), checked while git runs and after | Bytes alone don't bound the work: many tiny files are cheap on disk but slow to measure and search. |
| The cache folder is per user by default, created private (0700), and refused if it is a link or belongs to another user; clones are adopted only if they are real folders this user owns | Cache hits are keyed by folder name, so whoever can write in the folder could plant a fake clone. |
| Checkout size checked again, and the clone deleted if it's over the cap | GitHub's size figure is for compressed history, not the checkout. |
| Clone into `.tmp-<uuid>`, then rename | A half-finished clone is never served. |

`read_file` now checks the real path as well as the lexical one. A symlink that escapes the root is refused even if one got past the clone settings, and so is one in a local folder the person opened. `search_code` and `search_docs` already skipped symlinks while walking.

### Policy by mode

| | Local (loopback) | Private app | Public demo |
|---|---|---|---|
| Local folders | any, or only under `REPO_ALLOWED_ROOTS` | off unless `REPO_ALLOWED_ROOTS` is set | off |
| GitHub | on | on, private repos via `GITHUB_TOKEN` | public only, no token |
| Max repository (`REPO_MAX_MB`) | 500 MB | 200 MB | 50 MB |
| Max files and folders (`REPO_MAX_FILES`) | 200,000 | 100,000 | 50,000 |
| Cache cap (`REPO_CACHE_MAX_MB`) | 2000 MB | 1000 MB | 500 MB |
| Downloads at once | 2 | 1 | 1 |
| Wait for a download slot (queue length) | 120 s (4) | 60 s (4) | 30 s (3) |
| Clone timeout | 120 s | 120 s | 60 s |

These sizes fit the Container Apps replicas. Microsoft Learn's storage-mounts page gives a replica 1 GiB of ephemeral storage at 0.25 vCPU (the demo) and 2 GiB at 0.5 vCPU (the private app). The worst case is a full cache plus one download that still has its history: about 600 MB on the demo and 1.4 GB on the private app. No Bicep change is needed, and the variables can override the defaults later.

### The cache

- Each clone's size is measured once, then the least recently used clones are evicted until the total fits.
- Never evicted: the clone just made, one still downloading, or one a running question holds (`/api/ask` holds its codebase for the whole run).
- Using an id refreshes its clone. Evicting a clone retires its id, and the UI then asks the person to open it again.
- On startup, clones already in the folder are adopted (measured and reusable), then evicted down to the cap. This covers a restart, or the CLI running next to the web app. Temp folders older than an hour are removed.
- A clone whose folder has disappeared (another process, an OS temp cleaner) is noticed: a cache hit checks the folder is still there and clones it again if not, and an id whose folder is gone counts as expired, so the person is asked to open it again.
- Only names this code creates are ever touched.
- The folder defaults to a per-user cache folder (`%LOCALAPPDATA%\codebase-qa\repos` on Windows, `$XDG_CACHE_HOME` or `~/.cache/codebase-qa/repos` elsewhere), not the shared temp folder. Whatever folder is used must be a real folder owned by this user; it is made private (0700). The image sets `REPO_CACHE_DIR=/tmp/codebase-qa-repos`, which is fine there: the container has one user, who creates the folder at runtime.
- A download is shared by everyone who asked for that commit. When all of them give up (close the page), git is stopped and its slot or queue place is freed.

### The demo

The scripted model is now stateless. It works out its next turn from the conversation it is sent, as a real model would, so concurrent visitors no longer share one script. It reads the codebase from the system prompt:

- **Its own repository:** the existing scripted answer plays.
- **Any other repository:** a three-step tour runs for real (`search_docs`, `read_file README.md`, `search_code TODO`). The answer is then filled in from those results, and says plainly that a template wrote it, not Claude.

## 5. Security review

These are the invariants this phase touches, checked one by one:

- **`safeResolve()`:** still applied to every model-supplied path, and now backed by a real-path check. The root itself comes only from the registry, never from the model.
- **Read-only tools:** no tool was added or changed. `/mcp/<id>` builds the same server with the same `readOnlyHint` annotations.
- **The review agent's isolation:** unchanged. It still connects to `/mcp`.
- **The guards on the web API:** `POST /api/repo` sits behind the same Host, Origin and JSON checks and the sign-in gate. A test covers a cross-site request.
- **Keyless demo:** the image still holds no keys. The demo's registry uses an unauthenticated GitHub client and refuses private repositories.

### New risks, and what limits them

- **Prompt injection from a cloned repository.** A README can contain instructions aimed at the model. As with PR content, the Ask tools are read-only and confined to the root, and there's no write or network tool, so the worst case is a misleading answer.
- **Abuse of the public demo.** Anyone can make it download repositories. It accepts only public repositories up to 50 MB, one download at a time, with at most three more waiting up to 30 seconds. Downloads have a 60-second timeout, the disk watchdog, and a 500 MB cache. Ask's run limit and the request guards still apply. Each visitor may have two opens in progress, and an abandoned open stops its download. Visitors are told apart by login on the private app, and by address on the demo: `infra/main.bicep` sets `TRUST_PROXY_HOPS=1`. Container Apps ingress appends the client's address to `X-Forwarded-For`, and only the rightmost entry comes from Azure (Microsoft Learn, ingress overview), which is the entry Express uses with one trusted hop. A client-supplied `X-Forwarded-For` can't fake another visitor.
- **GitHub's rate limit.** The demo makes two unauthenticated API calls per new repository (GitHub allows 60 an hour per IP). Lookups are reused for five minutes, and concurrent requests share one, so a popular repository costs two calls per five minutes, not two per visitor. When the limit is hit, the person sees a clear 429.
- **Local folders.** When local folders are open with no `REPO_ALLOWED_ROOTS`, which is the default on loopback, the person can point the assistant at any folder they can read, including private files outside code. That's the same trust as `REPO_PATH`. The loopback bind and the Host and Origin checks keep other websites out. Set `REPO_ALLOWED_ROOTS` to narrow it.

## 6. Testing

- **`test/repos.test.ts` (new, 21 tests):**
  - parsing, including option-like branches and Windows paths;
  - the policy for each mode;
  - local folders: missing, a file, outside the allowlist, turned off;
  - id expiry;
  - the exact git arguments and environment, including that the token never appears in arguments;
  - private, oversized and unknown repositories refused before download, and a checkout over the cap deleted;
  - de-duplicated concurrent downloads, eviction, and adopting clones from an earlier run;
  - failure paths: a failed clone (reported, and its temp folder removed), GitHub rate limits and errors, a branch that moved during the clone, no token where private repos are off, and cleaning up abandoned downloads at startup;
  - `execGit` with Node standing in for git: stdout, the last stderr line on failure, and the timeout.
  - A fake `git` runner and the in-memory GitHub keep it offline.
- **`test/tools.test.ts`:** a file symlink and a directory junction that escape the root are both refused. The file symlink test skips on Windows without Developer Mode; CI runs it on Linux.
- **`test/mcp.test.ts`:** `/mcp/<id>` serves the chosen root, refuses unknown ids, needs the token, and answers only POST.
- **`test/web-app.test.ts`:** open a folder, then ask with its id and see the tools search that folder. Also bad input, a missing folder, an unknown id, a cross-site request, the server without a registry, and an unexpected failure (a plain 500 with no details).
- **`test/demo-model.test.ts` (new):** `tourAnswer` filled in from real tool output on a temporary repo (README heading, badge skipped, docs and TODO hits), empty repos, long introductions, the stateless script choice, and the full tour through the real agent loop.
- **`test/ask-cli.test.ts` (new):** `--repo` anywhere on the line, and its mistakes.
- **`test/agent.test.ts`:** `repoLabel` in the system prompt, and `localToolProvider(root)`.
- **`test/github.test.ts`:** `getRepo` and `getCommitSha`, including branch names with slashes.
- **`repo-picker.spec.ts`:** the helpers, and the component with a fake `Api`: hidden when nothing can be opened, opening and reporting a repo, a refusal, cancelling a download, going back, prefilling without opening, and locking while a question runs.
- **`ask.spec.ts` (new):** `Ask` sends `repoId` only for a chosen codebase, names it in the label, and switches the demo's suggestion.
- Two tests were checked by breaking the code on purpose: they fail if `read_file` drops the real-path check, or if `Ask` stops sending `repoId`.
- **Manual checks:**
  - a real clone of `octocat/Hello-World` on Windows;
  - the demo server opening `octocat/Spoon-Knife` and running the tour;
  - the demo refusing a local folder;
  - the built-in demo script unchanged.

## 7. Follow-ups

- **The reviewer.** Let it open the PR's repository at its head commit through the same registry, so surrounding-code lookups match the PR.
- **More than one replica.** A shared cache (Azure Files) and a shared registry would allow scaling out.
- **Show the cache.** Show cached repositories in the UI for quick switching.

## 8. Review findings and what changed

The project's own reviewer looked at PR #11: minor issues, 5 suggestions, 3 nits, nothing blocking. Each finding was checked against the code:

| Finding | Outcome |
|---|---|
| `isInside` used `startsWith("..")`, so names such as `..cache` were refused | **Fixed.** This bug predates Phase 6: `safeResolve` had it too. Both now use one exact, segment-wise check: the relative path is `..` or starts with `..` plus a separator. Tested with `..cache/` and `...notes`. |
| `killed` is also set when output passes `maxBuffer`, so that was reported as a timeout | **Fixed.** `execGit` checks `ERR_CHILD_PROCESS_STDIO_MAXBUFFER` first ("more output than expected"), then a deliberate stop (`AbortError`), then the timeout. |
| The size cap was enforced only after the full checkout was on disk | **Fixed** with the disk watchdog (section 4). Git is stopped at twice the cap while it's still downloading. |
| A second download was refused at once, and repeat opens spent GitHub API calls | **Fixed:** a short queue for download slots (wait limit and length per mode, then 429), and a five-minute lookup cache. Policy checks still run on cached lookups. |
| No test that `/mcp/<id>` answers 401 (not 404) without the token | **Added.** Known and unknown ids both get 401 without the right token. Only with it does an unknown id become 404. |
| Possible race between the real-path check and the read | **No change.** `read_file` reads the real path it checked, so a symlink swapped in afterwards can't redirect it, and clones have no symlinks. A comment now explains this. |
| The two commits (API and clone) can differ | **Comment added** in `checkout` explaining why that's still correct. |
| Status codes came from matching message text | **Fixed.** `GitHubClient` throws `GitHubError` with `status`. The registry maps 401 to a plain "GitHub rejected this server's GITHUB_TOKEN" message. |

**A per-visitor limit on `/api/repo`** was deferred here and added after the third review (below).

### Second review

The reviewer's second pass found three suggestions and two nits, all in the clone cache and the path check:

| Finding | Outcome |
|---|---|
| A cache hit trusted the in-memory list without checking the folder still exists | **Fixed.** A hit checks the folder and clones again if it's gone. An id whose folder is gone counts as expired. |
| Adopted clones weren't evicted, so the cache could start over its cap | **Fixed.** Eviction runs at the end of cache setup. |
| Eviction could remove a clone that a running question is reading | **Fixed.** `RepoRegistry.hold(id)` keeps a clone from being evicted. `/api/ask` holds its codebase for the whole run and releases it however the run ends. The hold is per process: the CLI and the web app sharing a cache folder can't see each other's holds, but either one then gets a clear "open it again" instead of read errors. |
| `rename` onto an existing folder records the temp copy's size | **Comment added.** It's the same commit checked out the same way, so the size is the same. |
| `safeResolveReal` fell back to the lexical path on any `realpath` error | **Fixed.** Only "doesn't exist" errors (`ENOENT`, `ENOTDIR`) fall through. Any other error, such as a symlink loop or missing permission, refuses the path. A dangling symlink is refused too. |

### Third review

Three suggestions and three nits:

| Finding | Outcome |
|---|---|
| The default cache folder was a predictable path in the shared temp folder, and any `*__<12 hex>` folder in it was adopted, so another local user could plant a fake clone | **Fixed.** The default is now a per-user cache folder. The folder is created 0700, then checked with `lstat`: it is refused if it is a link, not a folder, or owned by another uid, and a looser mode is tightened. Adopted entries are checked with `lstat` and must be real folders this user owns. A link that takes a clone's name is replaced, never served (the rename fallback now uses `lstat` too). Tested: a linked cache folder, a foreign owner (simulated uid), loosened permissions (Linux), and a planted link. |
| The watchdog walked the whole tree every second; many tiny files make that expensive | **Fixed.** The walk streams each folder (`opendir`) and stops at the file limit (`REPO_MAX_FILES`), which is also enforced on the checkout. The next measurement waits at least twice as long as the last one took. Tested with a git that creates thousands of tiny files. |
| The root's `realpath` silently fell back to the unresolved root | **Fixed.** It fails closed: "The repository root could not be checked (…); open the codebase again." |
| `existsSync` blocked the event loop on every `lookup()` | **Fixed.** `lookup`, `hold` and `rootFor` are async (`fs.stat`), and re-check the id after the stat. `hold` now returns the root and info with `release`, so `/api/ask` checks and holds in one step. |
| A shared download ignored the caller's abort, and `/api/repo` had no per-user limit | **Fixed.** `/api/repo` passes a signal that fires when the client disconnects. Each request follows the shared download; when the last one leaves, git is stopped and its slot or queue place is freed. Each visitor (by login, or by address with `TRUST_PROXY_HOPS`) may have two opens in progress, so a cancel-and-retry isn't refused. The demo's Bicep sets `TRUST_PROXY_HOPS=1`. Tested: a lone cancel stops git and frees the slot, one cancel doesn't stop a download someone else needs, a cancelled wait leaves the queue, the visitor limit, forwarded addresses trusted only when configured, and a disconnect freeing the visitor's place. |
| `readFile` recomputed `safeResolve` just for its label | **Fixed.** One check returns both the lexical and the real path; the label uses the lexical one. A test pins that a path through an in-repo link keeps the name that was asked for. |

The demo's `TRUST_PROXY_HOPS=1` was then set in `infra/main.bicep` (see section 5).

### Fourth review

Four suggestions and three nits:

| Finding | Outcome |
|---|---|
| The CLI's `rootFor` could return undefined, and `localToolProvider(undefined)` falls back to the built-in repo, so it would answer about the wrong codebase under the chosen one's name | **Fixed.** The CLI holds the codebase for the run (`hold`) and stops with a clear error if it's gone. |
| A throw from `openStream` (after the hold and run slot were taken, but before the `try`) would leak both | **Fixed** in `/api/ask` and `/api/review`: the stream opens inside the `try`, and a failure to open it is a logged, plain 500. Tested by making `writeHead` throw: the hold and the slot are released and the next question runs. |
| A full commit id passed the lookup but `git clone --branch` takes only branches and tags, so it failed later as a 502 | **Fixed.** Full SHA-1 or SHA-256 ids are refused up front with a 400 ("enter a branch or tag"). Shorter hex strings are still allowed, since they can be branch names. |
| `read_file` read whole files with no size cap, and could open a FIFO or device in a local folder | **Fixed.** It opens the file once (non-blocking, so a FIFO can't hang it), checks the handle is a regular file of at most 10 MB, and reads from that handle. Tested: over and at the cap, a folder, and a named pipe (Linux). |
| The id cap claimed "oldest first" but reuse kept the original position | **Fixed.** Every use and re-registration moves the id to the end, so the cap drops the least recently used. Tested with a cap of two. |
| git's environment dropped CA-bundle, `ALL_PROXY` and Windows folder variables | **Fixed.** `SSL_CERT_FILE`, `SSL_CERT_DIR`, `GIT_SSL_CAINFO`, `GIT_SSL_CAPATH`, `CURL_CA_BUNDLE`, `ALL_PROXY`, `LOCALAPPDATA`, `APPDATA` and `PROGRAMDATA` pass through; none carry secrets, and git's own config is still ignored. |
| Without `TRUST_PROXY_HOPS`, anonymous demo visitors share a limit | **Already fixed** in `infra/main.bicep` (`6e3182d`), probably after this review's snapshot. The demo server now also warns at startup when it listens publicly without it. |

### Fifth review

Two suggestions and a nit:

| Finding | Outcome |
|---|---|
| The lookup cache lowercased the whole key, ref included, so `@Main` and `@main` (different branches) shared an entry for five minutes | **Fixed.** Only owner and repo are lowercased (GitHub treats them case-insensitively); the ref is kept as typed. Tested: other casing of owner/repo reuses the lookup, a ref differing only in case is looked up again. Checked by restoring the old key: the test fails. |
| A rejection from `hold()` in `/api/ask` wasn't caught | **Fixed.** Express 5 (which this project uses) would have answered with its default 500, not hung, but the route now catches it and answers a plain JSON 500. Tested, along with the path where the run limit refuses the question after the hold was taken (the hold is released). |
| Logins and addresses shared one key space for the per-visitor limit | **Fixed.** Keys are `user:<login>` (lowercased, as GitHub logins are case-insensitive) and `ip:<address>`. Tested: two signed-in users from one address each get their own limit. |

### Sixth review

| Finding | Outcome |
|---|---|
| No test that git's own config is ignored | **Added.** The git-environment test now asserts `GIT_CONFIG_NOSYSTEM=1` and that `GIT_CONFIG_GLOBAL` is the registry's empty file (a real file, so it works on Windows). Secrets were already asserted absent. |
| `release` pulled off the hold object; `COMMIT_ID` declared below its use | **Tidied** (consistency and readability only). |
| The symlink swap window in `read_file` for local folders | **No change.** Using it needs write access to a folder the person chose on their own machine at the exact moment of the read; clones have no symlinks. A second `realpath` or `O_NOFOLLOW` (last component only) wouldn't close it fully. Dangling and looping links are already tested. |
| Anonymous demo visitors share a limit without `TRUST_PROXY_HOPS`; add a global cap | **Already in place.** `infra/main.bicep` sets it, the demo warns at startup without it, and the registry's slot and queue limits are the global cap. |
| (raised again) Nothing in the web app itself warns when `TRUST_PROXY_HOPS` is missing | **Added** in `web-app.ts`, where the limit lives, so it covers any server built on it. The first anonymous `/api/repo` request that arrives through a proxy (it carries `X-Forwarded-For`) while no proxy is trusted logs one warning. It detects the actual condition instead of guessing from the bind address. Tested: no warning for direct requests or with the proxy trusted, and one warning however many requests follow. |
