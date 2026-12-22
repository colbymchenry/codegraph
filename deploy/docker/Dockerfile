FROM node:22-bookworm-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
    git \
    curl \
    ca-certificates \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json ./
COPY ui/package.json ./ui/package.json

RUN npm ci

COPY . .

RUN npm run build && npm link && npm install -g supergateway && npm cache clean --force

COPY deploy/docker/sync-repos.sh /usr/local/bin/sync-repos.sh
RUN chmod +x /usr/local/bin/sync-repos.sh
