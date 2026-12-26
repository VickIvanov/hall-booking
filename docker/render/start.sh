#!/bin/sh
# Entry point of the single-container Render image (docker/render.Dockerfile): migrate → idempotent seed → serve.
# nginx listens on $PORT (Render's) and routes /api → API on 127.0.0.1:3000, /crm/ → mock CRM on 127.0.0.1:4000,
# everything else → the built SPA. The API process also runs the webhook worker and the mock CRM (main.mjs).
set -eu

: "${DATABASE_URL:?DATABASE_URL is required (Render: fromDatabase connectionString)}"
NGINX_PORT="${PORT:-10000}"

# Public origin: Render sets RENDER_EXTERNAL_URL (https://<service>.onrender.com); local runs pass their own.
PUBLIC_URL="${RENDER_EXTERNAL_URL:-http://localhost:$NGINX_PORT}"
PUBLIC_URL="${PUBLIC_URL%/}"
export PUBLIC_WEB_URL="${PUBLIC_WEB_URL:-$PUBLIC_URL}"
export PUBLIC_API_URL="${PUBLIC_API_URL:-$PUBLIC_URL}"
export CORS_ORIGIN="${CORS_ORIGIN:-$PUBLIC_URL}"
# The worker posts the demo webhooks to the mock CRM through the service's own public URL. This exact URL is the only
# internal target the SSRF guard allows (WEBHOOK_ALLOWED_URL_PREFIXES unset → MOCK_CRM_WEBHOOK_URL only).
export MOCK_CRM_WEBHOOK_URL="${MOCK_CRM_WEBHOOK_URL:-$PUBLIC_URL/crm/webhooks/hall-booking}"

# Internal ports (loopback only; Render routes only $PORT).
export PORT=3000 HOST=127.0.0.1
export MOCK_CRM_PORT=4000 MOCK_CRM_HOST=127.0.0.1 MOCK_CRM_BASE_PATH=/crm
export MOCK_CRM_TARGET_API_URL=http://127.0.0.1:3000

# Seed → mock CRM link file ({ endpoint_id, secret }, mode 600) in a private dir of this container.
mkdir -p "$(dirname "$MOCK_CRM_SHARED_FILE")" /tmp/nginx
chmod 700 "$(dirname "$MOCK_CRM_SHARED_FILE")"

node --import tsx backend/scripts/migrate.ts
node --import tsx backend/scripts/seed.ts

sed "s/__PORT__/$NGINX_PORT/" docker/render/nginx.conf > /tmp/nginx/nginx.conf
nginx -c /tmp/nginx/nginx.conf -e /dev/stderr # daemonizes; tini (PID 1) reaps it

exec node --import tsx docker/render/main.mjs
