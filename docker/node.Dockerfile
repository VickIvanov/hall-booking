# Runtime image for backend, worker and mock-crm (TypeScript executed via tsx).
FROM node:22-alpine
WORKDIR /app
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
