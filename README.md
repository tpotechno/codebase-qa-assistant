# Codebase Q&A and PR Review Assistant

An agentic assistant built on the Claude API that answers questions about a codebase and reviews GitHub pull requests, grounded in the actual code and docs. Its tools are served by a custom **MCP server** over Streamable HTTP, so the same tools work for this app, Claude Code, and any other MCP client. It runs on **Azure Container Apps**, deployed from GitHub Actions on every merge.

**[▶ Try the live demo](https://codebase-qa-demo.ambitiousdesert-11a1c74b.westus2.azurecontainerapps.io)**. It runs a scripted model over this repo's own source, so no sign-up or API key is needed. Try **Ask a question**, open any small public GitHub repo in the **Codebase** field to watch the tools run on it, then **Review a pull request** on the sample PR.

**Stack:** TypeScript / Node, Claude API (`@anthropic-ai/sdk`), Claude Agent SDK (`@anthropic-ai/claude-agent-sdk`), Model Context Protocol (`@modelcontextprotocol/sdk`), GitHub REST API, Express, Angular 21 (signals, zoneless). **Cloud:** Azure Container Apps, Container Registry, Key Vault, Bicep, GitHub Actions with OIDC.

![Asking a question: the answer streams in on the left, the agent's steps on the right](docs/screenshots/ask.png)

## Status

- **Phase 1 — complete.** Hand-written Messages API tool loop.
- **Phase 2 — complete.** Custom MCP server (Streamable HTTP) with code search, file reading, and documentation retrieval; the agent discovers its tools from the server at runtime.
- **Phase 3 — complete.** Pull-request review: GitHub PR tools on the MCP server, and a `review` command orchestrated by the Claude Agent SDK that returns a structured, line-anchored review and can publish it to GitHub.
- **Phase 4 — complete.** Angular web UI: streaming answers, a live trace of every tool call, and PR reviews you can read before posting the exact draft to GitHub.
- **Phase 5 — complete.** Hosting on Azure. Every merge deploys from GitHub Actions to Azure Container Apps, with infrastructure as code (Bicep) and keyless OIDC sign-in:
  - a [public, scripted demo](https://codebase-qa-demo.ambitiousdesert-11a1c74b.westus2.azurecontainerapps.io);
  - the real assistant, private behind GitHub sign-in and an allowlist, with its keys in Key Vault.
- **Phase 6 — complete.** Ask about any codebase: enter a folder path or a GitHub repository (`owner/repo`, `owner/repo@branch` or a github.com URL) and the server opens it, shallow-cloning GitHub repos into a size-capped cache. The tools are unchanged and stay confined to the chosen repo.

### Tools

| Tool | What it does |
|---|---|
| `search_code` | Case-insensitive search across text files; returns `file:line` hits with context, capped at `k` |
| `read_file` | Reads a file with line numbers, 200 lines per call; refuses any path outside the repo root, anything that isn't a regular file, and files over 10 MB |
| `search_docs` | Retrieval over READMEs, design docs, and ADRs: heading-aware chunking + BM25 ranking, returns cited passages |
| `get_pr` | A GitHub PR's title, description, author, branches, head commit, and changed files with line counts |
| `get_pr_diff` | The PR diff with new-file line numbers in a gutter, paged at ~24k characters; one file at a time with `path`. Lockfiles and minified bundles are collapsed unless requested by `path` |
| `post_review` | Publishes a review as a single **COMMENT** (never approve or request changes). Off unless enabled; see below |

Every tool validates its inputs with zod schemas and returns compact output to keep context and token use down. All but `post_review` are marked read-only (`readOnlyHint`).

## Quick start (Windows / PowerShell)

```powershell
npm install
Copy-Item .env.example .env
# edit .env: set ANTHROPIC_API_KEY and REPO_PATH (the repo you want to ask about)
npm run ask -- "Where is the HTTP interceptor configured, and what does it add to requests?"
```

To ask about a different codebase without editing `.env`, pass `--repo` with a folder or a GitHub repository:

```powershell
npm run ask -- --repo C:\source\repos\other-app "Where is configuration loaded?"
npm run ask -- --repo octocat/Hello-World "What is this?"
```

Without `MCP_SERVER_URL` set, tools run in-process (Phase 1 mode). Tool calls print to stderr as they happen (`↳ search_code {...}`), followed by the answer and a token summary.

### Using the MCP server

Terminal 1 — start the server:
```powershell
npm run serve
# MCP server "codebase-qa" listening at http://127.0.0.1:3333/mcp
```

Terminal 2 — set `MCP_SERVER_URL=http://127.0.0.1:3333/mcp` in `.env`, then ask as usual:
```powershell
npm run ask -- "Why does the server refuse to bind to 0.0.0.0 without a token?"
# Tools: mcp:http://127.0.0.1:3333/mcp
```

### Reviewing a pull request

```powershell
npm run review -- tpotechno/codebase-qa-assistant#1
# or a URL:  npm run review -- https://github.com/owner/repo/pull/123
```

The review agent reads the PR, pages through the whole diff, looks up surrounding code with the repo tools when it needs context, and prints a review:

```
## AI review: owner/repo#123

**Verdict:** Minor issues (1 blocker, 2 suggestions)

<summary>

### Comments
- **blocker** `src/server.ts:42` — PORT may be unset; Number(undefined) is NaN. Default to 3000.
...
[9 turn(s), $0.0812, 41.3s]
```

- **Draft by default.** Nothing is posted unless you add `--post`. `--out review.md` also saves it to a file.
- **Publishing:** `npm run review -- owner/repo#123 --post` posts the summary plus inline comments on the exact lines. Comments that land outside the diff are moved into the summary instead of failing the review.
- **One terminal.** If `MCP_SERVER_URL` isn't set, the command starts a private MCP server in-process on a random port with a one-time token.
- **Spend cap.** Each review stops at `REVIEW_MAX_BUDGET_USD` (default $1.00).

**GitHub token.** Public PRs work without one (GitHub allows 60 unauthenticated requests per hour). For private repos, higher limits, or `--post`, create a fine-grained token at github.com → Settings → Developer settings → Personal access tokens → Fine-grained tokens, limited to the repositories you want reviewed, with **Pull requests: Read and write** and **Contents: Read-only**. Put it in `.env` as `GITHUB_TOKEN=`.

## Web UI

```powershell
npm run web:install   # once: install the Angular app's packages
npm run web:build     # build the UI
npm run web           # http://localhost:3334
```

Uses the same `.env` as the command line. Two modes:

- **Choose a codebase.** The **Codebase** field above the question opens another one: a folder path (e.g. `C:\source\repos\my-app`) or a GitHub repository (`owner/repo`, `owner/repo@branch` or a github.com URL). A GitHub repository is downloaded first, a shallow clone kept in a cache, so the first question about it waits a few seconds. **Back to** returns to `REPO_PATH`.
- **Ask a question.** The answer streams in as it's written. The Steps panel shows each tool call as it happens (what was searched, which lines were read) with the result one click away. Short notes Claude writes before calling a tool appear there too, so the answer itself stays clean.
- **Review a pull request.** Enter `owner/repo#123` or a PR link. You get the verdict, the summary, and comments grouped by file with their line numbers. **Post to GitHub** publishes exactly the draft on screen, as a comment: the server keeps each review it generates and posts it by id, at most once, and refuses if the PR has new commits since the review started.

![Reviewing a pull request: verdict, summary, and line comments grouped by file](docs/screenshots/review.png)

**Try it without an API key:** `npm run web:demo` serves the UI on port 3335 with a scripted stand-in for Claude. The repo tools run for real against this repository, or against a small public GitHub repo you open (the demo then runs a short scripted tour and says the answer text is a template); the review uses a sample PR (`acme/widgets#7`) from an in-memory GitHub, and nothing is sent anywhere.

**Hosted demo:** the same scripted demo is live at [codebase-qa-demo.ambitiousdesert-11a1c74b.westus2.azurecontainerapps.io](https://codebase-qa-demo.ambitiousdesert-11a1c74b.westus2.azurecontainerapps.io). To run the container locally: `docker build -t codebase-qa-demo . && docker run -p 3335:3335 codebase-qa-demo`.

**Developing the UI:** run `npm run web` in one terminal and `npm run web:dev` in another, then open http://localhost:4200. `ng serve` reloads on save and proxies `/api` to the server.

**Security.** The server holds your Anthropic and GitHub credentials, so it listens on `127.0.0.1` only and rejects requests whose `Host` isn't its own (DNS rebinding), requests from other sites' pages (`Origin` check), and anything that isn't JSON (cross-site forms). Only reviews the server itself produced can be posted (by id, once each, for an hour), so nothing that reaches the API can publish arbitrary text under your GitHub account. Raw HTML in model output is shown as text. Closing the tab or pressing **Stop** cancels the run, so it stops spending. At most two runs can be active at once.

| Variable | Default | Purpose |
|---|---|---|
| `WEB_PORT` | `3334` | Port for `npm run web` |
| `REPO_ALLOWED_ROOTS` | — | Folders that local paths must be inside (comma-separated). Unset locally: any folder. Hosted: local folders are off unless set |
| `REPO_ALLOW_GITHUB` | `true` | Set `false` to stop opening GitHub repositories |
| `REPO_MAX_MB` / `REPO_CACHE_MAX_MB` | 500 / 2000 locally, 200 / 1000 hosted, 50 / 500 demo | Largest repository to open, and the clone cache's disk cap |
| `REPO_MAX_FILES` | 200000 locally, 100000 hosted, 50000 demo | Most files and folders a checkout may have |
| `REPO_CACHE_DIR` | per-user cache folder (`%LOCALAPPDATA%\codebase-qa\repos`, or `~/.cache/codebase-qa/repos`) | Where GitHub clones are kept. Must belong to this user and not be a link; made private (0700) |
| `TRUST_PROXY_HOPS` | — (trust no proxy) | Proxies in front of the app (1 on Container Apps), so anonymous visitors each get their own limit on opening codebases (two at a time) |

**Opening other codebases safely.** You choose the codebase; the model can't. The server turns what you typed into an id and serves that root to the agent, and the tools never accept a root. GitHub repositories are untrusted, so they're cloned shallow over https only, with symlinks checked out as plain files, no hooks, no submodules, and no user or system git config. git also gets a stripped environment with no API keys, and the token is passed as a header, never in a URL. Size and file count are checked before download (size), watched while git runs (git is stopped if the clone grows past either cap), and checked again after. Clones live in a private folder that must belong to the server's user, so nobody else on the machine can plant a fake one. Each visitor can have at most two opens in progress, and closing the page stops a download nobody else is waiting for. `read_file` also checks real paths, so a symlink can't lead outside the repository.

## Running on Azure

Two apps run on Azure Container Apps from one container image. `.github/workflows/deploy.yml` builds and deploys both on every merge to `main`:

- **Public demo** (`codebase-qa-demo`). This is `npm run web:demo` in a container. It has no keys, so it costs nothing in model usage, and visitors can't steer its tools.
- **Private app** (`codebase-qa`). This is the real assistant (`npm run web`): Claude, the Agent SDK reviewer, and posting to GitHub. Container Apps authentication signs visitors in with GitHub, and the server admits only allowlisted GitHub logins. The Anthropic key, GitHub token and OAuth secret live in Key Vault, and the app holds only references to them.

How it's put together:

- **No stored Azure credential.** GitHub Actions signs in with OpenID Connect, trusted for this repo's `azure-demo` environment only.
- **Everything in Bicep.** `infra/registry.bicep`, `infra/main.bicep` and `infra/private.bicep` define the registry, logging, environment, identities, Key Vault and both apps.
- **Checked on every deploy.** Smoke tests confirm the demo is healthy, and that the private app is up and refuses requests that aren't signed in.
- **About $5 a month.** Both apps scale to zero, so the cost is mostly the registry.

Setup, step by step: [docs/azure_deployment.md](docs/azure_deployment.md). Design and decisions: [docs/azure_design.md](docs/azure_design.md) ([PDF](docs/azure_design.pdf)).

### Using the MCP server from Claude Code

With the server running:
```powershell
claude mcp add --transport http codebase-qa http://127.0.0.1:3333/mcp
```
Claude Code can then call the repo tools and the PR tools, e.g. "use codebase-qa to summarize the risky parts of PR #12".

### Server configuration

| Variable | Default | Purpose |
|---|---|---|
| `REPO_PATH` | current folder | Repository the tools are confined to |
| `MCP_PORT` | `3333` | Port to listen on |
| `MCP_HOST` | `127.0.0.1` | Bind address; local-only by default, with DNS-rebinding protection |
| `MCP_AUTH_TOKEN` | — | If set, clients must send `Authorization: Bearer <token>`. **Required** for any non-local host |
| `GITHUB_TOKEN` | — | GitHub token for the PR tools (private repos, higher rate limits, posting) |
| `GITHUB_ALLOW_POST` | `false` | Set `true` to register `post_review` on a standalone server (also needs `GITHUB_TOKEN`). `npm run review --post` enables it on its embedded server automatically |
| `REVIEW_MAX_BUDGET_USD` | `1` | Spend cap per review |

`GET /health` returns server name and version without auth, for uptime checks.

### Troubleshooting

- **`401 invalid x-api-key`** — the key was rejected. Values in `.env` take priority over Windows environment variables, so check the `.env` line is exactly `ANTHROPIC_API_KEY=sk-ant-...` (no quotes or spaces), or create a new key in the Console.
- **`GitHub 404` / `GitHub 403`** on a PR — the PR is private or you hit the unauthenticated rate limit; set `GITHUB_TOKEN`.
- **`Review failed: spend cap ... reached`** — raise `REVIEW_MAX_BUDGET_USD` for very large PRs.
- **"Can't reach the local server" in the browser** — start it with `npm run web`. **"The web UI isn't built yet"** — run `npm run web:build`.
- **`Could not connect to MCP server`** — start it with `npm run serve` in another terminal, or remove `MCP_SERVER_URL` from `.env` to use local tools.
- **`npm.ps1 cannot be loaded ... not digitally signed`** — run `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned`, or use `npm.cmd` instead of `npm`.
- **npm 12 `install-scripts` warning for esbuild** — run `npm install-scripts approve esbuild`, then `npm install`.

## Tests

```powershell
npm run typecheck
npm test          # API, agents, MCP server
npm run web:test  # Angular UI
```

The tests need no API key or network. The web API tests stream real Server-Sent Events from the server, using a fake Claude client that streams text and a fake GitHub, and check the cross-site protections. The Angular tests cover the event-stream parser, the trace, and the review helpers. The rest cover the tools directly, document chunking and ranking, the MCP server over real HTTP (tool discovery, schema validation, path-traversal refusal, bearer-token auth), the GitHub client against an in-memory fake GitHub API (paging, error hints, diff line mapping, folding out-of-diff comments), the review agent against a scripted Agent SDK message stream (read-only tool allowlist, spend cap, error handling), and the full agent loop running against the server with a scripted fake Claude client.

## Architecture

```
┌──────────────────────────────────────────────┐
│  Angular UI (web/) ── SSE over fetch ──┐      │  Phase 4
│  Web API (src/web-app.ts) ◀────────────┘      │
├──────────────────────────────────────────────┤
│  ask:    src/agent.ts — hand-written loop     │  Phase 1–2
│            └─ ToolProvider: local | MCP       │
│  review: src/review.ts — Claude Agent SDK     │  Phase 3
├──────────────────────────────────────────────┤
│  MCP server (src/mcp-server.ts)               │  Phase 2–3
│    Streamable HTTP · stateless · bearer auth  │
├──────────────────────────────────────────────┤
│  Data: repo files · doc index (BM25) · GitHub │  Phase 2–3
├──────────────────────────────────────────────┤
│  Azure Container Apps: demo + private app     │  Phase 5
│    GitHub Actions (OIDC) · Bicep · Key Vault  │
└──────────────────────────────────────────────┘
```

Design docs:
- **Phase 1, tool loop:** [docs/tool_loop_design.md](docs/tool_loop_design.md) ([PDF](docs/tool_loop_design.pdf))
- **Phase 2, MCP server:** [docs/mcp_server_design.md](docs/mcp_server_design.md) ([PDF](docs/mcp_server_design.pdf))
- **Phase 3, PR review:** [docs/pr_review_design.md](docs/pr_review_design.md) ([PDF](docs/pr_review_design.pdf))
- **Phase 4, web UI:** [docs/web_ui_design.md](docs/web_ui_design.md) ([PDF](docs/web_ui_design.pdf))
- **Phase 5, Azure deployment:** [docs/azure_design.md](docs/azure_design.md) ([PDF](docs/azure_design.pdf)); setup guide [docs/azure_deployment.md](docs/azure_deployment.md)
- **Phase 6, choosing a codebase:** [docs/repo_selection_design.md](docs/repo_selection_design.md) ([PDF](docs/repo_selection_design.pdf)); implementation plan [docs/repo_selection_plan.md](docs/repo_selection_plan.md)

The Phase 1 and 3–6 PDFs are generated from their Markdown, e.g. `python scripts/md_to_pdf.py docs/web_ui_design.md docs/web_ui_design.pdf` (requires `pip install reportlab`).

**Design notes**

- **Client-side MCP.** The agent connects to the server with the MCP client SDK, lists its tools, and translates them into Messages API tool definitions. This works against a server on `localhost`, and in the hosted apps against a private server inside the container. (The Messages API's built-in MCP connector needs a publicly reachable server; hosting the MCP server as its own endpoint is on the roadmap.)
- **Pluggable tool source.** The agent loop depends only on a `ToolProvider` interface, so in-process tools and MCP tools are interchangeable — and new server tools reach the agent with no agent code change.
- **Stateless server.** Each request gets a fresh server and transport, so it can scale horizontally behind a load balancer.
- **Two orchestration styles, on purpose.** `ask` keeps the hand-written Messages API loop; `review` uses the Claude Agent SDK, which owns the tool loop, MCP connection, permissions, turn limit, spend cap, and structured output. Same tools, two ways to drive them.
- **The model never gets the write tool.** The review agent's allowlist is read-only and runs in `dontAsk` permission mode with no built-in tools, isolated from local Claude settings and other MCP servers. It returns a JSON-schema-validated review; publishing is a separate step you trigger with `--post`.
- **PR content is untrusted.** The review agent reads code written by whoever opened the PR, which could include instructions aimed at the model (prompt injection). Mitigations: the agent has only read-only tools and can't post; every comment is validated against the diff; `@mentions` in posted text are wrapped in code spans so a review can't ping people; owner/repo values are validated before any authenticated request. Still read a review before posting it with `--post` on PRs from people you don't know.
- **Line-accurate inline comments.** Diffs are annotated with new-file line numbers so the model cites lines GitHub accepts; comments are validated against the diff hunks before posting, since one bad line makes GitHub reject the whole review.
- **Lexical retrieval first.** `search_docs` uses BM25 with no embedding model or vector store. It exposes the same query → cited passages interface an embedding retriever would, so it can be upgraded without touching the tool contract.

## Roadmap

- **Evaluation suite.** Answer grounding and review quality, scored on a labeled set and run in CI.
- **Hosted MCP endpoint.** The MCP server as its own Container App behind a bearer token, usable from any MCP client.
- **Review with the PR's own code.** The reviewer still looks up surrounding code in the server's own repository; it could open the PR's repository at its head commit with the same registry.
- **Azure DevOps pull requests**, behind the same interface as GitHub.
- **Tracing** of agent runs (OpenTelemetry).


## License

Copyright © 2026 Todd Oppel. All rights reserved. The code is public for viewing
and evaluation; it may not be used, copied, modified or distributed without permission.
See [LICENSE](LICENSE).
