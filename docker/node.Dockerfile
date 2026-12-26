# Image for backend, worker and mock-crm (TypeScript executed via tsx).
# The `typecheck` stage fails the build on type errors; the runtime stage depends on it, so a broken tree never
# becomes an image (tsx itself only strips types).

FROM node:22-alpine AS typecheck
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/shared/package.json packages/shared/
COPY backend/package.json backend/
COPY frontend/package.json frontend/
COPY mock-crm/package.json mock-crm/
RUN npm ci --workspace @hb/backend --workspace @hb/mock-crm --workspace @hb/shared --include-workspace-root --ignore-scripts
COPY tsconfig.base.json ./
COPY packages/shared packages/shared
COPY backend backend
COPY mock-crm mock-crm
RUN npm run typecheck -w @hb/shared -w @hb/backend -w @hb/mock-crm && touch /tmp/typecheck.ok

FROM node:22-alpine
WORKDIR /app
COPY --from=typecheck /tmp/typecheck.ok /tmp/typecheck.ok
COPY package.json package-lock.json ./
COPY packages/shared/package.json packages/shared/
COPY backend/package.json backend/
COPY frontend/package.json frontend/
COPY mock-crm/package.json mock-crm/
RUN npm ci --workspace @hb/backend --workspace @hb/mock-crm --workspace @hb/shared --include-workspace-root=false --omit=dev --ignore-scripts
COPY tsconfig.base.json ./
COPY packages/shared packages/shared
COPY backend backend
COPY mock-crm mock-crm
ENV NODE_ENV=production
