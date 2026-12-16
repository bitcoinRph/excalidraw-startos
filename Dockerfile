FROM --platform=${BUILDPLATFORM} node:24@sha256:8530f76a96d88820d288761f022e318970dda93d01536919fbc16076b7983e63 AS build

WORKDIR /opt/node_app

# pnpm is provided by corepack, at the version pinned by "packageManager" in
# package.json
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable

COPY . .

# do not ignore optional dependencies:
# Error: Cannot find module @rollup/rollup-linux-x64-gnu
#
# the pnpm store lives in a cache mount, so packages are copied (not linked)
# into node_modules
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    npm_config_target_arch=${TARGETARCH} pnpm install --frozen-lockfile \
    --store-dir /pnpm/store --package-import-method copy \
    --config.fetch-timeout=600000

ARG NODE_ENV=production

# Self-hosted build: collaboration, share links and AI use this server
# (the engine) instead of excalidraw.com's cloud services, and the page loads
# nothing from third-party hosts. Vite gives these precedence over .env files.
ENV VITE_APP_STORAGE_BACKEND=self-hosted \
    VITE_APP_BACKEND_V2_GET_URL=/api/v2/ \
    VITE_APP_BACKEND_V2_POST_URL=/api/v2/post/ \
    VITE_APP_WS_SERVER_URL=/ \
    VITE_APP_AI_BACKEND=/api/ai \
    VITE_APP_FIREBASE_CONFIG={}

RUN npm_config_target_arch=${TARGETARCH} pnpm build:app:docker

# Ship lean: drop source maps (17 MB the browser never needs) and gzip text
# assets once here, so nginx serves them precompressed (gzip_static).
RUN cd excalidraw-app/build \
    && find . -name '*.map' -delete \
    && find . -type f \( -name '*.js' -o -name '*.css' -o -name '*.html' -o -name '*.svg' \
         -o -name '*.json' -o -name '*.webmanifest' -o -name '*.txt' -o -name '*.xml' \) \
         -size +1k -exec gzip -9 -k -n {} +

# The engine (scenes API, diagram compiler, renderer, MCP, collaboration
# relay, AI bridge): bundled with upstream's own element and export code.
RUN --mount=type=cache,id=npm-cache,target=/root/.npm \
    cd startos/engine && npm ci --no-audit --no-fund && node build.mjs

# Native canvas for the target platform (musl only; npm also fetches the
# glibc build): the engine's only runtime dependency outside the bundle
FROM node:24-alpine@sha256:e67514e5d0f6c46656005e1b693b2ec9d52e80b641307de684d4a015ba7a4eaf AS engine-deps
WORKDIR /opt/engine
COPY startos/engine/package.json startos/engine/package-lock.json ./
RUN --mount=type=cache,id=npm-cache-musl,target=/root/.npm \
    npm ci --omit=dev --no-audit --no-fund \
    && find node_modules -mindepth 1 -maxdepth 1 ! -name '@napi-rs' -exec rm -rf {} + \
    && rm -rf node_modules/@napi-rs/canvas-*-gnu* \
    && node -e "require('@napi-rs/canvas').createCanvas(1, 1)"

FROM node:24-alpine@sha256:e67514e5d0f6c46656005e1b693b2ec9d52e80b641307de684d4a015ba7a4eaf AS noderuntime

FROM nginx:stable-alpine-slim@sha256:2c605dbeab79a6b2a63340474fe58119d0ef95bdc4b1f41df0aa689659b3d13b

# node runtime for the engine; copied from the official musl build rather than
# apk-installed so the image needs no package fetches at build time
COPY --from=noderuntime /usr/local/bin/node /usr/local/bin/node
COPY --from=noderuntime /usr/lib/libstdc++.so.6 /usr/lib/libgcc_s.so.1 /usr/lib/

COPY --from=build /opt/node_app/excalidraw-app/build /usr/share/nginx/html
COPY startos/api/nginx-default.conf /etc/nginx/conf.d/default.conf
COPY --from=build /opt/node_app/startos/engine/dist/main.mjs /usr/lib/excalidraw-engine/main.mjs
COPY --from=engine-deps /opt/engine/node_modules /usr/lib/excalidraw-engine/node_modules

HEALTHCHECK CMD wget -q -O /dev/null http://localhost || exit 1
