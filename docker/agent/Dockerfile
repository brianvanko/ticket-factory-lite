# Image for the coding and reviewing agent: Claude Code, git, Node. Adapted from ticket-factory docker/agent/Dockerfile (MIT).
# No credentials are baked in and none are passed at run time: the container gets a per-run token for the model proxy only.
FROM node:22-bookworm-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates curl ripgrep python3 \
 && rm -rf /var/lib/apt/lists/*
RUN npm install -g pnpm@10.11.0 && npm cache clean --force
# Pin Claude Code. Change it on purpose, in a reviewed commit.
ARG CLAUDE_CODE_VERSION=2.1.330
RUN npm install -g @anthropic-ai/claude-code@${CLAUDE_CODE_VERSION} && npm cache clean --force
ENV CI=1 \
    HOME=/home/agent \
    npm_config_update_notifier=false \
    DISABLE_AUTOUPDATER=1 \
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1
# The root filesystem is mounted read-only at run time; /home/agent and /tmp are tmpfs.
RUN mkdir -p /workspace /home/agent && chmod 1777 /workspace /home/agent
WORKDIR /workspace
