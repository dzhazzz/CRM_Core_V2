FROM node:24.22.3-bookworm AS build
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY backend/tsconfig.json ./backend/tsconfig.json
COPY backend/src/ ./backend/src/
COPY tools/apply-busboy-patch.mjs ./tools/apply-busboy-patch.mjs
RUN npm run build:backend

COPY frontend/index.html frontend/tsconfig.json frontend/vite.config.mts ./frontend/
COPY frontend/src/ ./frontend/src/
RUN npm run typecheck:frontend && npm run build:frontend

FROM node:24.22.3-bookworm AS production-dependencies
WORKDIR /app

COPY package.json package-lock.json ./
COPY tools/apply-busboy-patch.mjs ./tools/apply-busboy-patch.mjs
RUN npm ci --omit=dev && node tools/apply-busboy-patch.mjs

FROM node:24.22.3-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production
USER root

COPY package.json ./
COPY --from=production-dependencies /app/node_modules ./node_modules
COPY --from=build /app/dist/backend ./dist/backend
COPY --from=build /app/frontend/dist ./dist/frontend

EXPOSE 3000
ENTRYPOINT ["node"]
CMD ["dist/backend/main.js"]
