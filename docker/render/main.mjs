// Single-container Render image: the API (with the webhook worker in-process, RUN_WORKER_IN_PROCESS=1) and the mock
// CRM share one Node process (one runtime + one TypeScript loader instead of three) — each still listens on its own
// loopback port behind nginx (see start.sh). Run as `node --import tsx docker/render/main.mjs`.
await import('../../backend/src/server.ts');
await import('../../mock-crm/src/server.ts');
