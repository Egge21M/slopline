# syntax=docker/dockerfile:1
FROM oven/bun:1.3.14 AS bun-runtime

FROM node:22.23.1-bookworm-slim

COPY --from=bun-runtime /usr/local/bin/bun /usr/local/bin/bun

RUN apt-get update \
    && apt-get install --yes --no-install-recommends bash ca-certificates git ripgrep \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production

COPY --chown=node:node index.ts ./
COPY --chown=node:node src ./src

RUN mkdir -p /var/lib/slopline && chown node:node /var/lib/slopline

ENV SLOPLINE_DATABASE_PATH=/var/lib/slopline/slopline.sqlite

USER node

ENTRYPOINT ["bun", "run", "index.ts"]
CMD ["run"]
