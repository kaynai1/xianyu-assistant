FROM node:24-bookworm-slim AS build
WORKDIR /app
# Both stages use the repository lockfile, including the validated Patchright API.
COPY package.json package-lock.json ./
COPY apps/api/package.json ./apps/api/package.json
COPY apps/web/package.json ./apps/web/package.json
# Skip the root developer lifecycle hook; containers do not manage host dev jobs.
RUN npm ci --workspace apps/api --include-workspace-root=false --ignore-scripts
WORKDIR /app/apps/api
COPY apps/api/tsconfig.json ./
COPY apps/api/src ./src
RUN npm run build

FROM node:24-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production
ENV TZ=Asia/Shanghai
RUN sed -i 's|deb.debian.org|mirrors.aliyun.com|g' /etc/apt/sources.list.d/debian.sources \
    && apt-get update \
    && apt-get install -y --no-install-recommends wget ca-certificates fonts-noto-cjk \
    && wget -q -O /tmp/google-chrome.deb https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb \
    && apt-get install -y --no-install-recommends /tmp/google-chrome.deb \
    && rm -f /tmp/google-chrome.deb \
    && rm -rf /var/lib/apt/lists/* \
    && google-chrome --version
RUN sed -i 's|deb.debian.org|mirrors.aliyun.com|g' /etc/apt/sources.list.d/debian.sources \
    && apt-get update \
    && apt-get install -y --no-install-recommends unzip xvfb xauth \
    && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
COPY apps/api/package.json ./apps/api/package.json
COPY apps/web/package.json ./apps/web/package.json
RUN npm ci --workspace apps/api --include-workspace-root=false --ignore-scripts --omit=dev
WORKDIR /app/apps/api
COPY --from=build /app/apps/api/dist ./dist
COPY apps/api/config ./config
COPY apps/api/THIRD_PARTY_NOTICES.md ./THIRD_PARTY_NOTICES.md
COPY apps/api/licenses ./licenses
COPY apps/api/docker-entrypoint.sh ./docker-entrypoint.sh
RUN sed -i 's/\r$//' ./docker-entrypoint.sh && chmod 755 ./docker-entrypoint.sh
# Keep the idempotent migration runner and SQL files in the runtime image so
# production deploys can migrate the existing PostgreSQL volume before the
# API/Worker processes start serving new code.
COPY apps/api/scripts/migrate.mjs ./scripts/migrate.mjs
COPY apps/api/scripts/check-system-users.mjs ./scripts/check-system-users.mjs
COPY apps/api/scripts/verify-delivery-cutover.mjs ./scripts/verify-delivery-cutover.mjs
COPY apps/api/scripts/purge-deleted-account.mjs ./scripts/purge-deleted-account.mjs
COPY apps/api/scripts/cleanup-retained-records.mjs ./scripts/cleanup-retained-records.mjs
COPY apps/api/migrations ./migrations
ENTRYPOINT ["./docker-entrypoint.sh"]
CMD ["node", "dist/index.js"]
