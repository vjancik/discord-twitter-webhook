# syntax=docker/dockerfile:1
FROM oven/bun:1.5-alpine AS base
WORKDIR /usr/src/app

FROM base AS install
ARG TARGETARCH
COPY package.json bun.lock ./
RUN --mount=type=cache,id=bun-$TARGETARCH,target=/root/.bun/install/cache \
    bun install --frozen-lockfile --production

FROM base AS release
ENV NODE_ENV=production
COPY --from=install /usr/src/app/node_modules node_modules
COPY package.json tsconfig.json ./
COPY src ./src
# Compose mounts ./data and the config file from the host
RUN mkdir data && chown bun:bun data

USER bun
CMD ["bun", "src/index.ts"]
