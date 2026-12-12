# syntax=docker/dockerfile:1
# React 19 migration service: API + dashboard + workers in one image.
FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/recipes/package.json packages/recipes/
COPY packages/service/package.json packages/service/
RUN npm ci --no-audit --no-fund
COPY packages/recipes packages/recipes
COPY packages/service packages/service
RUN npm run build && npm prune --omit=dev

FROM node:24-bookworm-slim
# git for clone/push; ca-certificates for HTTPS; corepack provides yarn/pnpm for target repos.
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates tini \
    && rm -rf /var/lib/apt/lists/* && corepack enable
ENV NODE_ENV=production DATA_DIR=/data PORT=8080 COREPACK_ENABLE_DOWNLOAD_PROMPT=0
WORKDIR /app
COPY --from=build /app/node_modules node_modules
COPY --from=build /app/package.json ./
COPY --from=build /app/packages/recipes/package.json packages/recipes/
COPY --from=build /app/packages/recipes/dist packages/recipes/dist
COPY --from=build /app/packages/service/package.json packages/service/
COPY --from=build /app/packages/service/dist packages/service/dist
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
ENTRYPOINT ["/usr/bin/tini", "--", "node", "packages/service/dist/cli.js"]
CMD ["serve"]
