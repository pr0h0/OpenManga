FROM oven/bun:1.5-debian AS web
WORKDIR /app
COPY package.json bun.lock tsconfig.base.json ./
COPY apps ./apps
COPY packages ./packages
ARG BUN_REGISTRY=https://registry.npmjs.org
RUN --mount=type=cache,id=open-manga-bun-cache,target=/root/.bun/install/cache,sharing=locked \
    bun install --frozen-lockfile --ignore-scripts --registry "$BUN_REGISTRY" \
    --cache-dir /root/.bun/install/cache
# The web bundle bakes in its own build stamp (vite.config.ts); the commit comes in the same way as the app image's.
ARG GIT_SHA=""
RUN cd apps/web && bun run build

FROM nginx:1.31-alpine
COPY deploy/nginx/nginx.conf /etc/nginx/nginx.conf
# Templates: the image's entrypoint writes conf.d/default.conf and conf.d/openmanga.inc from them at start, filling in
# only ASSET_CSP_ORIGIN (the bucket origin S3 downloads redirect to, added to the app's CSP; empty for local storage)
# and NGINX_LOCAL_RESOLVERS (the container's DNS servers, which the entrypoint reads from /etc/resolv.conf).
ENV NGINX_ENTRYPOINT_LOCAL_RESOLVERS=1 \
    NGINX_ENVSUBST_FILTER="^(ASSET_CSP_ORIGIN|NGINX_LOCAL_RESOLVERS)$" \
    ASSET_CSP_ORIGIN=""
COPY deploy/nginx/default.conf /etc/nginx/templates/default.conf.template
COPY deploy/nginx/openmanga.inc /etc/nginx/templates/openmanga.inc.template
COPY --from=web /app/apps/web/dist /usr/share/nginx/html/app
