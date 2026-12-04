# UNTESTED: written in M8 on a machine without Docker. See docs/DEPLOYMENT.md before relying on it.
# Node services from one build: target `api` (API + integrations worker + db/ops commands) and target `web`.
#   docker build -f infra/docker/node.Dockerfile --target api -t ulixes-api .
#   docker build -f infra/docker/node.Dockerfile --target web --build-arg API_INTERNAL_URL=http://api:4000 -t ulixes-web .
FROM node:22-bookworm-slim AS build
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY backend/api/package.json backend/api/
COPY frontend/package.json frontend/
COPY packages/contracts/package.json packages/contracts/
COPY packages/db/package.json packages/db/
COPY packages/timeline/package.json packages/timeline/
RUN pnpm install --frozen-lockfile
COPY . .
# Next.js evaluates rewrites at build time: the API address the web server proxies to is fixed here.
ARG API_INTERNAL_URL=http://api:4000
ENV API_INTERNAL_URL=$API_INTERNAL_URL
RUN pnpm gen && pnpm build && pnpm build:web
RUN pnpm prune --prod || true

FROM node:22-bookworm-slim AS api
WORKDIR /app
ENV NODE_ENV=production API_HOST=0.0.0.0 API_PORT=4000
COPY --from=build /app /app
# Named volumes take the owner of the image directory on first mount.
RUN mkdir -p /data && chown node:node /data
USER node
EXPOSE 4000
HEALTHCHECK --interval=30s --timeout=5s CMD node -e "fetch('http://127.0.0.1:4000/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "backend/api/dist/server.js"]

FROM node:22-bookworm-slim AS web
WORKDIR /app/frontend
ENV NODE_ENV=production
COPY --from=build /app /app
USER node
EXPOSE 3000
CMD ["node", "node_modules/next/dist/bin/next", "start", "--port", "3000", "--hostname", "0.0.0.0"]
