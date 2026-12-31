# AGENTS.md — `reapd` Engineering & Review Guide

`reapd` is a self-hosted ephemeral PR preview and automated Playwright smoke-testing platform. Because it clones, builds, and runs untrusted PR containers, **concurrency ordering, secret redaction, and container/network boundaries are load-bearing**. Read the relevant section below before modifying code or reviewing a PR.

---

## 1. Monorepo Map & Strict Layer Boundaries (CI-Enforced)

```text
Route (apps/api) ──▶ Domain (packages/types) ◀── Service (apps/worker)
       │                                                  │
       └──────────▶ Storage (packages/db) ◀───────────────┘
                                              └─▶ Storage (packages/docker-client)
```

| Workspace | Role | Hard Boundary (enforced by `.github/workflows/all_lint_checks.yml`) |
|---|---|---|
| `packages/types` | Pure domain state machine (`VALID_TRANSITIONS`, `TERMINAL_STATUSES`) & Zod schemas | **Zero I/O dependencies** — `package.json` `dependencies` may **only** contain `zod`. |
| `packages/db` | Drizzle ORM schema, raw `0001_initial_schema.sql`, atomic repositories | Owns all SQL & `FOR UPDATE` locking. Keep `src/schema.ts` and `src/migrations/0001_initial_schema.sql` strictly in sync. |
| `packages/docker-client` | Hardened `dockerode` wrapper & 8-byte multiplexed log parser (`log-demux.ts`) | Owns **all** `dockerode` container/image calls. Never instantiate raw `dockerode` elsewhere. |
| `apps/api` | Fastify 5 webhook receiver, read-only REST endpoints, Redis Streams SSE (`/logs`) | **Never** import `drizzle-orm` or `dockerode` directly — delegate all persistence to `@reapd/db`. |
| `apps/worker` | BullMQ build consumer, Git cloner, BuildKit builder, Playwright smoke runner, reconciler, CLI (`reapd-cli.ts`) | Supports `REAPD_ROLE=all \| worker \| reconciler`. |
| `apps/web` | Next.js 15 App Router dashboard (`/` list, `/deployments/[id]` timeline + live `@xterm/xterm`) | Client-rendered (`'use client'`); browser-only libs (`@xterm/xterm`) must load via `next/dynamic({ ssr: false })`. |

### TypeScript & Runtime Execution Rules

- **No backend compile step:** `@reapd/types`, `@reapd/db`, and `@reapd/docker-client` set `"main": "./src/index.ts"`, and `apps/api` + `apps/worker` run TypeScript directly under **Node >=22** via `node --import tsx` (`noEmit: true`). Do not assume a `dist/` build exists.
- **ESM `.js` extensions:** Backend packages use `"type": "module"` + `"moduleResolution": "NodeNext"`. Relative TypeScript imports **must** end in `.js` (e.g. `import { x } from './foo.js'`). (`apps/web` uses `"bundler"` resolution with `extensionAlias` in `next.config.ts`.)
- **`exactOptionalPropertyTypes` & `noUncheckedIndexedAccess`:** Both are enabled in root `tsconfig.json`. Never pass `{ prop: maybeUndefined }` to an optional `prop?: T` field — omit it conditionally (`...(val !== undefined ? { prop: val } : {})`) or type the property `T | undefined`.
- **Banned patterns (CI fails immediately):** `@ts-ignore`, `@ts-nocheck`, test `.only(`, and tracked `.env` or `.pem` files anywhere in the repo.

---

## 2. Database, State Machine & Concurrency Invariants

1. **State machine single source of truth (`packages/types/src/domain/state-machine.ts`):**
   - Directed lifecycle: `QUEUED -> BUILDING -> STARTING -> TESTING -> LIVE -> EXPIRED`, with `SUPERSEDED` / `FAILED` edges from any pre-`LIVE` state.
   - `TERMINAL_STATUSES` (`FAILED`, `SUPERSEDED`, `EXPIRED`) have **no outbound edges**. `transitionDeploymentStatus` treats rows already in a terminal state as an idempotent no-op (`{ transitioned: false, finalStatus }`) rather than throwing.
   - Always record an immutable `deployment_events` audit row inside the **same transaction** as every status mutation.

2. **Deadlock-free lock hierarchy (`40P01` prevention):**
   - Any transaction that locks both `pull_requests` and `deployments` **must lock `pull_requests ... FOR UPDATE` FIRST, then `deployments ... FOR UPDATE`** (used by both `ingestPullRequestWebhook` and `transitionDeploymentStatus`).
   - Periodic reconciler batch queries (`expireDueDeployments`, `fenceStuckDeployments`) lock **only** `deployments` using `ORDER BY id FOR UPDATE SKIP LOCKED` and never touch `pull_requests`, guaranteeing zero deadlock cycles with active workers or webhooks.

3. **Generation fencing (`pull_requests.latest_generation`):**
   - When `row.generation < prRow.latest_generation`, `transitionDeploymentStatus` forces the worker's transition target to `SUPERSEDED` (unless already transitioning to `SUPERSEDED` or `EXPIRED`).
   - Sticky GitHub PR comments (`apps/worker/src/github/pr-comment.ts`) check `deployment.generation < latestGeneration` before `PATCH`, and on initial `POST`, `setPullRequestStickyCommentId` re-checks `latest_generation <= expectedGeneration` in SQL — if `false`, the worker `DELETE`s the newly created comment on GitHub so concurrent generations never leave duplicate comments.

4. **Reconciler TOCTOU snapshot order (`apps/worker/src/reconciler/index.ts`):**
   - `runReconcileSweep` **must** snapshot Docker resources (`listManagedContainers`, `listManagedImages`) **before** querying `getActiveDeploymentIds(db)`.
   - Reversing that order introduces a race where a worker transitions `BUILDING -> STARTING` and creates a container milliseconds after the DB read, causing the reconciler to mistake the brand-new live container for an orphan and `forceRemoveContainer` it.
   - Always skip containers and images whose `reapd.deployment_id` starts with `cli-` (manual local `reapd-cli up` previews).

5. **Column quirks:**
   - `deployments.commit_sha` is `CHAR(40)` in Postgres — always `.trim()` when mapping raw SQL rows.
   - `webhook_deliveries.delivery_id` (`X-GitHub-Delivery` UUID) is the primary key; `INSERT ... ON CONFLICT DO NOTHING RETURNING delivery_id` is the complete webhook idempotency gate.
   - `test_runs` enforces `UNIQUE (deployment_id)` — always write via `upsertTestRun`.

---

## 3. Security, Container & Network Isolation Invariants

1. **Webhook authentication & fork gating (`apps/api/src/index.ts`):**
   - Preserve the custom Fastify `application/json` `Buffer` parser on `/webhooks/github` so `verifySignature` (`timingSafeEqual` HMAC-SHA256) runs over raw bytes **before** `JSON.parse`.
   - Reject external or deleted-fork PRs (`head.repo === null || head.repo.id !== base.repo.id`) before queueing any build job.
   - Clamp Prometheus label values on `/webhooks/github` (`HANDLED_PR_ACTIONS`) so untrusted payloads cannot cause cardinality explosion, and keep proxy-header rejection (`X-Forwarded-*`, `CF-Connecting-IP`, etc.) on `GET /metrics`.

2. **Docker Socket Proxy & BuildKit (`infra/docker-compose*.yml`, `image-builder.ts`):**
   - Never mount `/var/run/docker.sock` into `api` or `worker`. All Docker Engine traffic goes over TCP to `tecnativa/docker-socket-proxy` with `PRIVILEGED: 0`, `HOST: 0`, `EXEC: 0`, `VOLUMES: 0`, `SWARM: 0` (lint-checked in CI).
   - `image-builder.ts` shells out to `docker build --progress=plain` (`DOCKER_BUILDKIT=1`) because `dockerode` lacks native BuildKit `/grpc` support. Validate `subpath` via `realpath` containment (`targetDir.startsWith(resolvedContext + sep)`) so symlinks or `..` cannot escape the cloned repo directory.

3. **Hardened preview containers (`packages/docker-client/src/client.ts`):**
   - Every preview container created by `createPreviewContainer` **must** set:
     - `Memory = 512 MB` and `MemorySwap = 512 MB` (disables swap thrashing)
     - `NanoCpus = 500_000_000` (`0.5` vCPU) and `PidsLimit = 100`
     - `CapDrop = ['ALL']` and `SecurityOpt = ['no-new-privileges:true']`
     - `LogConfig` with `'max-size': '10m'`, `'max-file': '1'`, `compress: 'false'` (Docker Engine rejects `compress: 'true'` when `max-file=1`)
     - `NetworkMode = 'reapd-preview-edge'` (never default `bridge` or `reapd-control-internal`)
   - Validate any OCI runtime (`REAPD_CONTAINER_RUNTIME`, e.g. `runsc` for gVisor on Linux) against `/^[a-zA-Z0-9._-]+$/` and omit `HostConfig.Runtime` completely when unset so local macOS / Docker Desktop uses default `runc`.
   - If `container.start()` throws, immediately `container.remove({ force: true, v: true })` so failed starts never leak stopped containers holding `reapd-pr-<N>` names.

4. **Network & port boundaries (`infra/`):**
   - Every published port in `infra/docker-compose*.yml` **must** bind `127.0.0.1` (verified by `jq` in `all_lint_checks.yml` and `ss -ltnH` on Linux in `full_stack_smoke_tests.yml`). In production (`docker-compose.prod.yml`), internal services (`postgres`, `redis`, `socket-proxy`) must publish **zero** host ports.
   - Note on macOS Docker Desktop: ports `<1024` (`:80`, `:443`) bind all interfaces despite `127.0.0.1:` (`docker/for-mac#5590`), and `host.docker.internal` reaches host loopback — local dev Compose is never hardened for untrusted PRs.
   - On Linux, `DOCKER-USER` + `INPUT` firewall rules (`apply-network-isolation.sh`) must allow `RELATED,ESTABLISHED` and `reapd-traefik -> preview` while dropping `preview <-> preview` lateral traffic, `preview -> host`, and `preview -> RFC1918 / CGNAT / 169.254.0.0/16`, and must remain idempotent across repeated runs.

5. **Secret redaction BEFORE truncation (`log-sink.ts`, `smoke-runner.ts`, `pr-comment.ts`):**
   - Always call `redactSecrets()` **before** slicing/truncating strings (`LOG_LINE_MAX_BYTES`, smoke `PER_ERROR_MAX_CHARS`, PR comment failure reason). Truncating first splits tokens (`ghs_...`, `github_pat_...`, `Authorization:`, URL credentials) across the cut boundary and leaks prefixes.
   - Bound regex input length (`MAX_REDACTION_INPUT_CHARS = 64 KB`) and keep URL-scheme quantifiers bounded (`{0,31}`) to avoid catastrophic backtracking on minified single-line build output.

6. **Git subprocess & token hygiene (`git-clone.ts`, `run-process.ts`, `auth.ts`):**
   - Reject `commitSha` values starting with `-` or containing whitespace/NUL, and pass `--` before `repoUrl` and `commitSha` in `git` commands.
   - Pass GitHub installation tokens via `GIT_CONFIG_COUNT` / `http.https://github.com/.extraHeader` (`Authorization: Basic ...`) — never in remote URLs, `.git/config`, or CLI arguments, and never allow tokens to follow cross-host redirects.
   - In `auth.ts`, `GITHUB_API_URL` is ignored when `NODE_ENV === 'production'` so production tokens are only ever minted against `https://api.github.com`.
   - In `runProcess`, send `SIGTERM` on abort and wait for child `'close'` before rejecting so callers never `rm -rf` a temp build directory while the child is still writing.

7. **Playwright smoke SSRF guard (`apps/worker/src/smoke/smoke-runner.ts`):**
   - `isAllowedSmokeRequestUrl` allows only `data:`/`blob:`/`about:`, the exact `previewOrigin` (`scheme + host + port`), and public subresources, while aborting loopback, single-label/internal hostnames (`.localhost`, `.local`, `.internal`, `.lan`), and private IPv4/IPv6 literals (including WHATWG hex-normalized IPv4-mapped IPv6 `::ffff:7f00:1`).
   - Ignore Chromium's synthetic `ERR_BLOCKED_BY_CLIENT` console error caused by `route.abort('blockedbyclient')`.
   - If Chromium is missing on a dev machine, throw `SmokeUnavailableError` → `SKIPPED` (unless `REAPD_SMOKE_REQUIRED=1`, which fails closed in CI).

---

## 4. Build Log Streaming, Metrics & Dashboard Invariants

- **Cancellation vs. Worker Shutdown (`apps/worker/src/jobs/build.ts`):**
  - `abortAllActiveBuilds()` passes `'worker_shutdown'` as `ac.abort('worker_shutdown')`. In `buildJobHandler`'s `catch`, `ac.signal.reason === 'worker_shutdown'` transitions the deployment to `FAILED`, whereas a Redis `cancel:deploy:<id>` abort transitions it to `SUPERSEDED`.
- **Redis Streams `noeviction` budget & end-marker authenticity (`log-sink.ts`, `deployments.ts`):**
  - Redis runs with `--maxmemory 256mb --maxmemory-policy noeviction`. Every `log-sink` flush pipelines `XADD ... MAXLEN ~ 2000` + `EXPIRE 21600` (6h safety TTL so `SIGKILL`'d workers never leave immortal keys), and `sink.end(status)` writes `end:<STATUS>` + `EXPIRE 86400` (24h).
  - Always check per-command `[err, res]` tuples from `ioredis` `pipeline.exec()` (not just promise rejection) to catch `OOM` / `NOAUTH` errors; log failures are rate-limited warnings and **must never fail a build**.
  - `parseBuildLogEndMarker` **requires** `entry.source === 'system'` so repo-controlled `git` or `build` output printing `end:LIVE` cannot spoof stream completion.
  - Seal `sink.end('LIVE')` **before** calling `bestEffortPostStickyPrComment` so GitHub API latency never leaves the dashboard SSE stream stuck in `"Live tailing"`.
  - On the API side (`GET /api/deployments/:id/logs`), `XREAD BLOCK` timeouts check Postgres for terminal status and perform a bounded grace read (`xreadFallbackGraceMs`) so `SIGKILL`'d workers or webhook-committed `SUPERSEDED` rows still close SSE streams cleanly.
- **Dashboard (`apps/web`):**
  - BuildKit (`docker build --progress=plain`) writes **all** normal build progress to `stderr` — never style `stderr` lines red in `formatTerminalLine()`.
  - In `LogTerminal.tsx`, call `es.close()` immediately inside the `event: end` listener so browser `EventSource` does not auto-reconnect in an infinite loop when the HTTP stream closes.
  - Use literal `process.env.NEXT_PUBLIC_API_URL` access in `apps/web/src/lib/api.ts` — Next.js inlines `NEXT_PUBLIC_*` at **build time**, not runtime (`docker build` requires `--build-arg NEXT_PUBLIC_API_URL=...`).
- **Prometheus metrics (`apps/api/src/metrics.ts`, `apps/worker/src/metrics.ts`):**
  - Each process (`service="api"`, `service="worker"`, `service="reconciler"`) increments `reapd_deployments_total` **only** for terminal transitions that it committed itself (`transitioned === true`) so `sum by (status) (increase(reapd_deployments_total[...]))` never double-counts.
  - Standalone `reconciler` (`REAPD_ROLE=reconciler`, default metrics `:9092`) passes `keepAlive: true` to `startReconciler` and runs without requiring `REDIS_URL`.

---

## 5. Development, Testing & CI Checklist

### Commands

```bash
# Local infra (generates .env secrets via init-env.sh, starts Compose, syncs PG password)
npm run certs:gen          # One-time mkcert *.preview.localhost certs
npm run infra:up
docker exec -i reapd-postgres psql -U reapd -d reapd < packages/db/src/migrations/0001_initial_schema.sql

# Typecheck across all 6 workspaces + Next.js build
npm run typecheck --workspaces --if-present
npm run build --workspace @reapd/web

# Unit tests (no external services required)
npm run test --workspace @reapd/docker-client --workspace @reapd/worker --workspace @reapd/api --workspace @reapd/web

# DB integration tests (requires running PostgreSQL 17 + applied 0001_initial_schema.sql)
npm run test --workspace @reapd/db

# Shell script lint (required before touching infra/scripts/*.sh)
shellcheck infra/scripts/*.sh
```

### Non-Obvious Local & Test Gotchas

- **`NODE_EXTRA_CA_CERTS` must be exported before Node starts:** Node reads `NODE_EXTRA_CA_CERTS` once at process boot (`process.loadEnvFile('.env')` is too late). Export `NODE_EXTRA_CA_CERTS="$(mkcert -CAROOT)/rootCA.pem"` in your shell before running the worker or smoke scripts against `*.preview.localhost`.
- **Node 22 `node --test` IPC serialization:** Heavy emoji output to `console.log`/`console.warn` inside subtests can fail on Node 22 with `Unable to deserialize cloned data`. Mock `console.log`/`console.warn` in chatty unit tests, and restore any mutated `process.env` keys in `finally`.
- **Portable shell scripts:** Avoid `sed -i` (incompatible flags between macOS BSD `sed` and Linux GNU `sed`); write to `mktemp` and overwrite instead (see `infra/scripts/init-env.sh`), and always clean up containers/images/temp dirs via `trap cleanup EXIT`.

### E2E Smoke Shards & Reserved Ports/Subdomains

Every `infra/scripts/*-smoke.sh` script **must** be added to `.github/workflows/full_stack_smoke_tests.yml` (enforced by `verify_smoke_coverage`), and any new `pr-<N>.preview.localhost` hostname used on Linux must be added to the `/etc/hosts` step in `full_stack_smoke_tests.yml`:

| Gate Script | API / Aux Ports | Queue / Repo Isolation | Subdomains |
|---|---|---|---|
| `cli-smoke.sh` (Phase 1) | Traefik `:443` | Docker labels (`phase1-smoke`) | `pr-1` |
| `phase2-smoke.sh` (Phase 2) | `reapd-cli` | `cli-pr-2-*` | `pr-2` |
| `phase3-smoke.sh` (Phase 3) | `API_PORT=3031` | `build-phase3-$$`, `repo=999301` | `pr-104`, `pr-301` |
| `phase4-smoke.sh` (Phase 4) | `API_PORT=3041`, metrics `19094`/`19095` | `build-phase4-$$`, `repo=999401` | `pr-202`, `pr-401` |
| `phase5-smoke.sh` (Phase 5) | `API_PORT=3051` | `build-phase5-$$`, `repo=999501` | `pr-501`, `pr-502`, `pr-503` |
| `phase6-smoke.sh` (Phase 6) | `API_PORT=3061`, metrics `19091`, mock GH `19061` | `build-phase6-$$`, `REAPD_SMOKE_REQUIRED=1` | `pr-601` |

### PR Gate Checklist

- Never open a PR directly from `main` or `release-*` (`validating_pr_branch_name.yml`).
- PR body **must** include exact headings `## Explanation`, `## Checklist`, `## Verification`, and `## LLM Disclosure` (`check_pr_description.yml`).
- New core backend test suites should be added to `REQUIRED_TESTS` in `.github/workflows/backend_unit_tests.yml`.
- Keep `"engines": { "node": ">=22" }` in `apps/api/package.json`, `apps/worker/package.json`, and `packages/db/package.json`.
