## infra

Infrastructure for the reapd local development stack and production deployment.

### Local development quick-start

```bash
# 1. Generate wildcard TLS certs for *.preview.localhost
npm run certs:gen

# 2. Start the full local stack (Traefik, Socket Proxy, PostgreSQL, Redis).
#    First run generates random Postgres/Redis passwords into your git-ignored .env
#    (`npm run env:init`, secrets are never printed).
npm run infra:up

# 3. Apply the database schema migrations
for f in packages/db/src/migrations/*.sql; do
  docker exec -i reapd-postgres psql -v ON_ERROR_STOP=1 -U reapd -d reapd < "$f"
done

# 4. Run the Phase 1 smoke test — verifies end-to-end routing
bash infra/scripts/cli-smoke.sh
```

### Stack components

| Service | Bound to loopback | Purpose |
|---|---|---|
| Traefik | 127.0.0.1:80\*, 127.0.0.1:443\*, 127.0.0.1:8080 | Reverse proxy + TLS termination |
| Docker Socket Proxy | 127.0.0.1:2375 | Restricted Docker API access |
| PostgreSQL 17 | 127.0.0.1:5432 | Primary relational database |
| Redis 7 | 127.0.0.1:6379 | BullMQ job queue + log streams |

All six published ports bind to `127.0.0.1` in `docker-compose.yml` (enforced in CI, and verified at
runtime via `ss -ltnH` on Linux). The API also listens on loopback by default (`REAPD_API_HOST`). If
you tunnel webhooks (ngrok / cloudflared), point the tunnel at `127.0.0.1:3001`.

> \* **macOS / Docker Desktop caveat (tested on Docker Desktop 4.97.0 / Engine 29.9.2):** Docker
> Desktop's privileged-port helper binds host ports below 1024 (Traefik's 80 and 443; see
> [`docker/for-mac#5590`](https://github.com/docker/for-mac/issues/5590)) on all interfaces
> regardless of the `127.0.0.1` prefix (`lsof -nP -iTCP:443 -sTCP:LISTEN` shows `*:443`). Ports
> 5432, 6379, 8080 and 2375 are strictly loopback-only on macOS, and the API is not routed through
> Traefik (Traefik's dashboard is on 8080 only). On untrusted networks on macOS, enable the system
> firewall or stop the stack. On Linux, the loopback bind applies to all six ports at runtime.

### Security posture (read before running untrusted PRs)

This stack is **dev-only and not hardened for untrusted PR code**.
- Postgres and Redis both require passwords (random, generated into `.env`, which is git-ignored). Never commit `.env`, `*.pem` or `*.key` files.
- All published ports bind to loopback (see above), but preview containers can still reach host-loopback services through `host.docker.internal` on Docker Desktop, which is why those credentials matter. Remaining hardening is tracked in [#17](https://github.com/Sandesh282/reapd/issues/17) (Phase 7).
- Build-time `RUN` steps run unsandboxed in BuildKit; only run repositories you trust.

### Networks

- `control-internal` — Fastify API, Worker, Reconciler, PostgreSQL, Redis, Socket Proxy. Isolated from preview containers and BuildKit.
- `preview-edge` (`br-reapd-edge`, default `172.30.0.0/24`) — Traefik and preview containers. Lateral (`preview <-> preview`), `preview -> host`, and `preview -> private/control-internal` traffic is dropped on Linux by `infra/scripts/apply-network-isolation.sh` (`DOCKER-USER` + `INPUT` chains).
- `build-net` (`br-reapd-build`, default `172.30.1.0/24`) — Isolated rootless `reapd-buildkit` daemon (`moby/buildkit:v0.35.2-rootless`). Attached to `build-net` only; `reapd-worker` connects solely via the shared `buildkit_sock` Unix socket volume at `/run/user/1000`. Lateral, private/metadata (`169.254.0.0/16`), and host `INPUT` traffic from `br-reapd-build` are dropped by `infra/scripts/apply-network-isolation.sh`.
  - **Pinned Dockerfile frontend (`BUILDKIT_SYNTAX` + `gateway.v0` allowlist):** `infra/buildkit/buildkitd.toml` restricts `gateway.v0` to `docker.io/docker/dockerfile` and `reapd-worker` passes a digest-pinned `BUILDKIT_SYNTAX` (`PINNED_BUILDKIT_SYNTAX` in `apps/worker/src/builder/image-builder.ts`) so untrusted PR `# syntax=` directives cannot load arbitrary frontends or bypass `BUILDKIT_CACHE_MOUNT_NS`. A cold `buildkit_cache` volume requires Docker Hub access on the first build to fetch the pinned frontend image (cached thereafter), and operators must bump that digest when pulling in `docker/dockerfile` frontend security fixes.

### Production Deployment & Host Firewall Persistence (Linux)

Docker Compose (`infra/docker-compose.prod.yml`) cannot configure or persist host `iptables` rules on its own. **Do not** start the production stack with raw `docker compose up` alone, or preview containers will be able to communicate laterally until firewall rules are applied.

1. **Start the production stack via `infra/scripts/prod-up.sh`** (boots `traefik`/`postgres`/`redis`/`socket-proxy`, applies and verifies `apply-network-isolation.sh --check`, and fails closed before starting `api`/`worker` if isolation is not active):
   ```bash
   bash infra/scripts/prod-up.sh
   ```
2. **Persist firewall rules across host reboots (and continuously re-verify every 30s)** with the bundled systemd units (adjust `/opt/reapd` in the unit files if deployed elsewhere):
   ```bash
   sudo cp infra/systemd/reapd-network-isolation.service /etc/systemd/system/
   sudo cp infra/systemd/reapd-network-check.service infra/systemd/reapd-network-check.timer /etc/systemd/system/
   sudo systemctl daemon-reload
   sudo systemctl enable --now reapd-network-isolation.service reapd-network-check.timer
   ```
   `apply-network-isolation.sh` atomically swaps the `REAPD-EDGE-FWD` and `REAPD-EDGE-IN` chains via `iptables-restore --noflush`, requires `net.bridge.bridge-nf-call-iptables=1`, and writes `/run/reapd/isolation-ok` only when full chain verification passes. In production (`REAPD_ISOLATION_MARKER=/run/reapd/isolation-ok`), `reapd-worker` starts paused and refuses to consume or boot preview containers whenever that marker is absent.
3. **Verify isolation at any time:**
   ```bash
   bash infra/scripts/apply-network-isolation.sh --check
   ```
   `infra/docker-compose.prod.yml` pins `reapd-traefik` to a static IP (`${REAPD_TRAEFIK_EDGE_IP:-172.30.0.2}` on `${REAPD_PREVIEW_EDGE_SUBNET:-172.30.0.0/24}`) and mounts `infra/traefik/traefik.prod.yml` (which disables `api.dashboard` and `api.insecure`) so Traefik's firewall allow rule remains valid across container restarts and no unauthenticated Traefik API is exposed on `reapd-preview-edge`.

4. **Upgrading an existing production host (subnet & systemd unit changes):**
   If `reapd-build-net` was previously created on `172.31.0.0/24` or an older `reapd-network-isolation.service` is installed, recreate `reapd-build-net`, re-copy the systemd unit, and reload systemd before running `prod-up.sh`:
   ```bash
   docker compose --env-file .env -f infra/docker-compose.prod.yml stop buildkit
   docker compose --env-file .env -f infra/docker-compose.prod.yml rm -f buildkit
   docker network rm reapd-build-net
   sudo cp infra/systemd/reapd-network-isolation.service /etc/systemd/system/
   sudo systemctl daemon-reload
   bash infra/scripts/prod-up.sh
   ```

