# One container: the sync server, which also serves the built web app (same origin).
FROM node:22-slim AS build
WORKDIR /app
RUN corepack enable
COPY . .
RUN pnpm install --frozen-lockfile
# The page talks to the server it was loaded from.
ENV VITE_SYNC_URL=same-origin
RUN pnpm build

FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production STATIC_DIR=/app/apps/web/dist PORT=8787
COPY --from=build /app /app
EXPOSE 8787
USER node
CMD ["node", "apps/server/dist/main.js"]
