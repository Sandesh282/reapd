# apps/worker/Dockerfile
# Production container image for @reapd/worker (supports REAPD_ROLE=worker | reconciler | all).
# Includes git + docker-cli + docker-cli-buildx so BuildKit builds talk to socket-proxy over TCP
# without mounting /var/run/docker.sock.
# Build from the repository root:
#   docker build -f apps/worker/Dockerfile -t reapd-worker:latest .

FROM node:22-alpine AS base
WORKDIR /app
ENV NODE_ENV=production

ARG TARGETARCH
ARG NIXPACKS_VERSION=v1.41.0
ARG NIXPACKS_SHA256_AMD64=0f55de7874507b9cf7502113120bd96f2ab6979f78d10eaf2eb2ade9207b3af6
ARG NIXPACKS_SHA256_ARM64=912bd02dd2bb6f9c3a9ed965fe8a68b4aa318dc7a2546e2eca6f2806a894ba39

RUN apk add --no-cache git docker-cli docker-cli-buildx ca-certificates curl \
  && ARCH="${TARGETARCH:-$(uname -m)}" \
  && case "${ARCH}" in \
       amd64|x86_64) NIXPACKS_ARCH="x86_64-unknown-linux-musl"; NIXPACKS_SHA256="${NIXPACKS_SHA256_AMD64}" ;; \
       arm64|aarch64) NIXPACKS_ARCH="aarch64-unknown-linux-musl"; NIXPACKS_SHA256="${NIXPACKS_SHA256_ARM64}" ;; \
       *) echo "Unsupported architecture for Nixpacks: ${ARCH}" >&2; exit 1 ;; \
     esac \
  && curl -fsSL "https://github.com/railwayapp/nixpacks/releases/download/${NIXPACKS_VERSION}/nixpacks-${NIXPACKS_VERSION}-${NIXPACKS_ARCH}.tar.gz" -o /tmp/nixpacks.tar.gz \
  && echo "${NIXPACKS_SHA256}  /tmp/nixpacks.tar.gz" | sha256sum -c - \
  && tar -xzf /tmp/nixpacks.tar.gz -C /usr/local/bin nixpacks \
  && chmod 0755 /usr/local/bin/nixpacks \
  && rm -f /tmp/nixpacks.tar.gz \
  && apk del curl \
  && nixpacks --version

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

