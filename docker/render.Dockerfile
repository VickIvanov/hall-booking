# Single-container image for Render's free plan (one web service, one $PORT, ~512 MB RAM, no shared volumes):
#   nginx :$PORT ─┬─ /         built SPA (frontend/dist)
#                 ├─ /api/     API (127.0.0.1:3000) + webhook worker in the same process (RUN_WORKER_IN_PROCESS=1)
#                 └─ /crm/     mock CRM (127.0.0.1:4000, base path /crm) — same Node process as the API
# Startup (docker/render/start.sh): migrate → idempotent seed → nginx → node. See render.yaml.
# docker compose does not use this file (docker/node.Dockerfile + docker/web.Dockerfile).

# ── Build: all workspaces, typecheck, frontend bundle.
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/shared/package.json packages/shared/
COPY backend/package.json backend/
COPY frontend/package.json frontend/
COPY mock-crm/package.json mock-crm/
RUN npm ci
COPY tsconfig.base.json ./
COPY packages/shared packages/shared
COPY backend backend
COPY mock-crm mock-crm
COPY frontend frontend
RUN npm run typecheck -w @hb/shared -w @hb/backend -w @hb/mock-crm -w @hb/frontend \
  && npm run build -w @hb/frontend

# ── Runtime: production dependencies only.
FROM node:22-alpine
RUN apk add --no-cache nginx tini
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/shared/package.json packages/shared/
COPY backend/package.json backend/
COPY frontend/package.json frontend/
COPY mock-crm/package.json mock-crm/
RUN npm ci --workspace @hb/backend --workspace @hb/mock-crm --workspace @hb/shared --include-workspace-root=false \
    --omit=dev --ignore-scripts \
  && npm cache clean --force
COPY tsconfig.base.json ./
COPY packages/shared packages/shared
COPY backend backend
COPY mock-crm mock-crm
COPY --from=build /app/frontend/dist web
COPY docker/render docker/render
# Tests are not part of the runtime image.
RUN rm -rf backend/test mock-crm/test packages/shared/test \
  && find backend/src mock-crm/src packages/shared/src -name '*.test.ts' -delete \
  && chmod +x docker/render/start.sh

ENV NODE_ENV=production \
    LOG_LEVEL=info \
    PORT=10000 \
    # One Node process (API + worker + mock CRM) under ~512 MB together with nginx; migrate/seed run before it.
    NODE_OPTIONS=--max-old-space-size=256 \
    RUN_WORKER_IN_PROCESS=1 \
    # Exactly one proxy in front of the API: this container's nginx, which resolves the client address from Render's
    # X-Forwarded-For chain itself (docker/render/nginx.conf) and overwrites the header.
    TRUST_PROXY=1 \
    OTP_TEST_CODE=0000 \
    MOCK_CRM_ENDPOINT_ID=7d1f0c4e-2b8a-4c3d-9e5f-6a7b8c9d0e1f \
    MOCK_CRM_SHARED_FILE=/tmp/hb-shared/mock-crm.json
EXPOSE 10000
# Unprivileged: the processes parse untrusted HTTP input and call tenant-controlled webhook URLs.
USER node
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["/app/docker/render/start.sh"]
