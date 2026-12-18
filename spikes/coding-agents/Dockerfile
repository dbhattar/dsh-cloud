# Throwaway image for the coding-agent spike (docs/research-coding-agents.md). Versions are pinned here on purpose.
FROM node:24-slim
ARG OPENCODE_VERSION=1.19.6
ARG GOOSE_VERSION=1.63.0
ARG MSWEA_VERSION=2.4.6
RUN apt-get update -qq && apt-get install -y -qq --no-install-recommends git python3 python3-venv curl ca-certificates bzip2 procps \
 && rm -rf /var/lib/apt/lists/*
RUN npm install -g "opencode-ai@${OPENCODE_VERSION}" && npm cache clean --force
RUN curl -fsSL "https://github.com/aaif-goose/goose/releases/download/v${GOOSE_VERSION}/goose-aarch64-unknown-linux-gnu.tar.bz2" | tar -xj -C /usr/local/bin \
 && ls /usr/local/bin | head
RUN python3 -m venv /opt/mswea && /opt/mswea/bin/pip install -q --no-cache-dir "mini-swe-agent==${MSWEA_VERSION}" && ln -s /opt/mswea/bin/mini /usr/local/bin/mini
RUN mkdir -p /work && chown node:node /work
USER node
WORKDIR /work
