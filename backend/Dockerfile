FROM oven/bun:1

WORKDIR /app/backend

COPY backend/package.json backend/bun.lock ./
RUN bun install --frozen-lockfile

COPY backend .
COPY frontend ../frontend

EXPOSE 3000

CMD ["bun", "run", "src/index.ts"]
