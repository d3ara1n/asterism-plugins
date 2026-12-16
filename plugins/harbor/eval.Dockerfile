# syntax=docker/dockerfile:1
# Build once per evaluation on the host. Only the archive enters task images.
FROM node:24.20.0-bookworm AS build
WORKDIR /runtime
COPY package.json ./
RUN --mount=type=cache,target=/root/.npm npm_config_nodedir=/usr/local npm install --omit=dev --no-audit --no-fund
COPY dist ./dist
COPY docs ./docs
COPY packages ./packages
RUN cp /usr/local/bin/node ./node
RUN --network=none ./node dist/headless.js --help \
  && ./node -e "const fs = require('node:fs'); require('node-pty'); require('@parcel/watcher'); fs.accessSync(require('@vscode/ripgrep').rgPath, fs.constants.X_OK);"
RUN tar -czf /headless.tgz package.json package-lock.json node dist docs packages node_modules

FROM scratch
COPY --from=build /headless.tgz /
