#!/usr/bin/env bash
# Runs the Playwright suite against a fresh, isolated docker compose stack (project hb-e2e, ports 18080/14000)
# and removes it (with its volumes) afterwards. Extra args go to `playwright test`. KEEP_STACK=1 keeps it running.
set -euo pipefail
cd "$(dirname "$0")/.."
compose=(docker compose -p hb-e2e -f docker-compose.yml -f docker-compose.e2e.yml)
cleanup() {
  if [[ "${KEEP_STACK:-}" != "1" ]]; then "${compose[@]}" down -v --remove-orphans >/dev/null 2>&1 || true; fi
}
trap cleanup EXIT
"${compose[@]}" up -d --build --wait
E2E_BASE_URL=http://localhost:18080 MOCK_CRM_URL=http://localhost:14000 E2E_FAST_RETRIES=1 \
  npx playwright test -c e2e/playwright.config.ts "$@"
