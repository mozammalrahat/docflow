# One Dockerfile for every app. `turbo prune` reduces the workspace to the app's dependency
# subgraph, so changing the web app never invalidates the worker image's install layer.
#   docker build -f docker/Dockerfile --build-arg APP=@app/api --target node-app .
#   docker build -f docker/Dockerfile --build-arg APP=@app/web --target web .

FROM node:22-alpine AS base
RUN npm install -g pnpm@9.15.0 turbo@2.11.13
ENV TURBO_TELEMETRY_DISABLED=1
WORKDIR /repo

FROM base AS pruner
ARG APP
COPY . .
RUN turbo prune "${APP}" --docker

FROM base AS builder
ARG APP
# Install layer depends only on manifests + lockfile of the pruned graph.
COPY --from=pruner /repo/out/json/ .
RUN pnpm install --frozen-lockfile
COPY --from=pruner /repo/out/full/ .
COPY tsconfig.base.json ./
RUN turbo run build --filter="${APP}"
# Self-contained production bundle: the app, its built workspace deps, prod node_modules only.
RUN if [ "${APP}" != "@app/web" ]; then pnpm --filter="${APP}" deploy --prod /prod; fi

FROM node:22-alpine AS node-app
ENV NODE_ENV=production
WORKDIR /app
COPY --from=builder /prod/ ./
USER node
CMD ["node", "--enable-source-maps", "dist/main.js"]

FROM nginx:1.27-alpine AS web
COPY docker/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=builder /repo/apps/web/dist/ /usr/share/nginx/html/
