FROM oven/bun:1 AS frontend

WORKDIR /app/frontend

COPY frontend/package.json frontend/bun.lock ./
RUN bun install --frozen-lockfile --production

COPY frontend .
RUN bun run build

FROM oven/bun:1

WORKDIR /app/backend

COPY backend/package.json backend/bun.lock ./
RUN bun install --frozen-lockfile --production

COPY backend .
COPY --from=frontend /app/frontend/dist ../frontend/dist

EXPOSE 3000

CMD ["bun", "src/index.ts"]
