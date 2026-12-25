# apps/worker/Dockerfile
# Production container image for @reapd/worker (supports REAPD_ROLE=worker | reconciler | all).
# Includes git + docker-cli + docker-cli-buildx so BuildKit builds talk to socket-proxy over TCP
# without mounting /var/run/docker.sock.
# Build from the repository root:
#   docker build -f apps/worker/Dockerfile -t reapd-worker:latest .

FROM node:22-alpine AS base
WORKDIR /app
ENV NODE_ENV=production

RUN apk add --no-cache git docker-cli docker-cli-buildx ca-certificates

COPY package.json package-lock.json ./
COPY packages/types/package.json ./packages/types/
COPY packages/db/package.json ./packages/db/
COPY packages/docker-client/package.json ./packages/docker-client/
COPY apps/api/package.json ./apps/api/
COPY apps/worker/package.json ./apps/worker/
COPY apps/web/package.json ./apps/web/

# `--include=dev` keeps `tsx` (a devDependency) installed for the `node --import tsx` entrypoint.
RUN npm ci --ignore-scripts --include=dev --workspace=@reapd/types --workspace=@reapd/db --workspace=@reapd/docker-client --workspace=@reapd/worker --include-workspace-root

COPY tsconfig.json ./
COPY packages/types ./packages/types
COPY packages/db ./packages/db
COPY packages/docker-client ./packages/docker-client
COPY apps/worker ./apps/worker

# Shared TMPDIR mountpoint for `worker` and `reconciler` in production Compose.
# Creating and chowning it before `USER node` ensures a fresh named volume inherits uid=1000 ownership.
RUN mkdir -p /var/lib/reapd-build && chown node:node /var/lib/reapd-build

USER node
EXPOSE 9091 9092
CMD ["node", "--import", "tsx", "apps/worker/src/index.ts"]

