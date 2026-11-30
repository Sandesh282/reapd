# apps/api/Dockerfile
# Production container image for @reapd/api (Fastify 5 webhook + REST + SSE server).
# Build from the repository root:
#   docker build -f apps/api/Dockerfile -t reapd-api:latest .

FROM node:22-alpine AS base
WORKDIR /app
ENV NODE_ENV=production

# Install workspace dependencies (cached layer when lockfile is unchanged)
COPY package.json package-lock.json ./
COPY packages/types/package.json ./packages/types/
COPY packages/db/package.json ./packages/db/
COPY packages/docker-client/package.json ./packages/docker-client/
COPY apps/api/package.json ./apps/api/
COPY apps/worker/package.json ./apps/worker/
COPY apps/web/package.json ./apps/web/

# `--include=dev` is required: the runtime entrypoint is `node --import tsx`, and `tsx` is a
# devDependency. With NODE_ENV=production, `npm ci` would otherwise omit it and the container
# would crash on start with ERR_MODULE_NOT_FOUND.
# Every workspace manifest is copied above because `npm ci` needs all of them to validate the lockfile.
RUN npm ci --ignore-scripts --include=dev --workspace=@reapd/types --workspace=@reapd/db --workspace=@reapd/api --include-workspace-root

# Copy only the workspaces needed by @reapd/api
COPY tsconfig.json ./
COPY packages/types ./packages/types
COPY packages/db ./packages/db
COPY apps/api ./apps/api

USER node
EXPOSE 3001
CMD ["node", "--import", "tsx", "apps/api/src/index.ts"]

