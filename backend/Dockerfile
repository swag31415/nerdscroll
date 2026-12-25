FROM oven/bun:1

WORKDIR /app/backend

COPY backend/package.json backend/bun.lock ./
RUN bun install --frozen-lockfile --production

COPY backend .
COPY frontend ../frontend

EXPOSE 3000

CMD ["bun", "src/index.ts"]
