# Control-plane image: API (bundled) + built SPA, served by one Cloud Run service.
# Base image pinned tag@digest (every stage the same); Dependabot's docker updates move both (AI-399).
FROM node:24-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530 AS build
WORKDIR /repo
RUN corepack enable
COPY . .
RUN pnpm install --frozen-lockfile
RUN pnpm --filter @andy/api --filter @andy/web build
# Production-only node_modules for the API.
RUN pnpm --filter @andy/api deploy --prod --legacy /out

FROM node:24-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530
# Image scan (AI-495): take Debian's security fixes newer than the pinned base, and drop npm,
# corepack and yarn, which the server never runs (their bundled packages carry most findings).
# A new value each UTC day (the build passes the date) re-runs this layer, so a cached layer
# never hides Debian security fixes released since it was built (AI-699).
ARG APT_REFRESH=unset
RUN echo "apt refresh: ${APT_REFRESH}" \
    && apt-get update --error-on=any \
    && apt-get upgrade -y --no-install-recommends \
    && dpkg --compare-versions "$(dpkg-query -W -f='${Version}' libc-bin)" ge 2.36-9+deb12u15 \
    && dpkg --compare-versions "$(dpkg-query -W -f='${Version}' bsdutils)" ge 2.38.1-5+deb12u4 \
    && rm -rf /var/lib/apt/lists/* \
    && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /opt/yarn-* \
        /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /usr/local/bin/yarn \
        /usr/local/bin/yarnpkg
WORKDIR /app
ENV NODE_ENV=production \
    WEB_ROOT=/app/public
COPY --from=build /out/node_modules ./node_modules
COPY --from=build /out/package.json ./package.json
COPY --from=build /repo/apps/api/dist ./dist
COPY --from=build /repo/apps/web/dist ./public
# AI-729: the commit this image was built from (the deploy passes it). Agent tasks read their
# procedure and result schema at this commit, so results match what this image checks. Last, so
# a new commit only adds this one layer.
ARG PLATFORM_SHA=
ENV PLATFORM_SHA=${PLATFORM_SHA}
USER node
EXPOSE 8080
CMD ["node", "--enable-source-maps", "dist/main.js"]
