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

# The Claude Code CLI for chat on the Claude subscription (AI-461, ADR-0185): Anthropic's own
# Linux binary from npm, one exact version, checked against the registry's sha512 before use.
# Not a pnpm dependency: at about 400 MB it would be downloaded by every install and CI job.
# To update: set both values from `npm view @anthropic-ai/claude-code-linux-x64@<version> dist.integrity`.
FROM node:24-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530 AS claude
ARG CLAUDE_CODE_VERSION=2.1.333
ARG CLAUDE_CODE_SHA512=DX5OhLe/2KSF8RhNE+qHfgksGAT4Cn8r9dpq1PNxNcQIg/6XPoOivqOTm3qjHOp0DDJPA01S9xeqSqvD5rV7ig==
WORKDIR /tmp/claude
RUN npm pack --silent "@anthropic-ai/claude-code-linux-x64@${CLAUDE_CODE_VERSION}" >/dev/null \
    && node -e 'const h=require("crypto").createHash("sha512").update(require("fs").readFileSync(process.argv[1])).digest("base64");if(h!==process.argv[2]){console.error("claude tarball hash mismatch");process.exit(1)}' \
        "anthropic-ai-claude-code-linux-x64-${CLAUDE_CODE_VERSION}.tgz" "${CLAUDE_CODE_SHA512}" \
    && mkdir -p /opt/claude \
    && tar -xzf "anthropic-ai-claude-code-linux-x64-${CLAUDE_CODE_VERSION}.tgz" -C /opt/claude --strip-components=1 package/claude \
    && chmod 0555 /opt/claude/claude

FROM node:24-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530
# Image scan (AI-495): take Debian's security fixes newer than the pinned base, and drop npm,
# corepack and yarn, which the server never runs (their bundled packages carry most findings).
# A new value each UTC day (the build passes the date) re-runs this layer, so a cached layer
# never hides Debian security fixes released since it was built (AI-699).
ARG APT_REFRESH=unset
RUN echo "apt refresh: ${APT_REFRESH}" \
    && apt-get update --error-on=any \
    && apt-get upgrade -y --no-install-recommends \
    && rm -rf /var/lib/apt/lists/* \
    && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /opt/yarn-* \
        /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /usr/local/bin/yarn \
        /usr/local/bin/yarnpkg
WORKDIR /app
ENV NODE_ENV=production \
    WEB_ROOT=/app/public \
    CLAUDE_BIN=/opt/claude/claude
COPY --from=claude /opt/claude/claude /opt/claude/claude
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
