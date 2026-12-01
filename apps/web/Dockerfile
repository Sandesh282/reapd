# apps/web/Dockerfile
# Production container image for @reapd/web (Next.js 15 dashboard).
# Build from the repository root:
#   docker build -f apps/web/Dockerfile -t reapd-web:latest .

FROM node:22-alpine AS base
WORKDIR /app
ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1

COPY package.json package-lock.json ./
COPY packages/types/package.json ./packages/types/
COPY packages/db/package.json ./packages/db/
COPY packages/docker-client/package.json ./packages/docker-client/
COPY apps/api/package.json ./apps/api/
COPY apps/worker/package.json ./apps/worker/
COPY apps/web/package.json ./apps/web/

# `--include=dev`: `next build` needs `typescript` (devDependency) to compile next.config.ts.
RUN npm ci --ignore-scripts --include=dev --workspace=@reapd/types --workspace=@reapd/web --include-workspace-root

COPY tsconfig.json ./
COPY packages/types ./packages/types
COPY apps/web ./apps/web

# NEXT_PUBLIC_* values are inlined into the browser bundle at BUILD time (see apps/web/src/lib/api.ts),
# so the API URL must be a build arg; setting it as a runtime env var has no effect on client code.
ARG NEXT_PUBLIC_API_URL=http://127.0.0.1:3001
ENV NEXT_PUBLIC_API_URL=$NEXT_PUBLIC_API_URL

RUN npm run build --workspace=@reapd/web && chown -R node:node /app/apps/web/.next

USER node
EXPOSE 3000
CMD ["npm", "run", "start", "--workspace=@reapd/web"]

