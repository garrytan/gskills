FROM ubuntu:24.04 AS base

ENV DEBIAN_FRONTEND=noninteractive
ARG NODE_VERSION=24.22.3
ARG BUN_VERSION=1.4.4
ARG HERMES_REPO=https://github.com/NousResearch/hermes-agent.git
ARG HERMES_COMMIT=f97608f178d1ffeca59860195ab7da295f7c8e5f
ARG HERMES_FLOOR_COMMIT=3c27eb6234bf91b8ceee9e9071591b31e9b148cb

RUN apt-get update && apt-get install -y --no-install-recommends \
    bash \
    ca-certificates \
    curl \
    git \
    python3.12 \
    python3.12-venv \
    python3-pip \
    unzip \
    xz-utils \
  && rm -rf /var/lib/apt/lists/* \
  && python3.12 --version

# Install pinned Node.js
RUN arch="$(dpkg --print-architecture)" \
  && case "$arch" in \
       amd64) node_arch="x64" ;; \
       arm64) node_arch="arm64" ;; \
       *) echo "Unsupported arch: $arch" >&2; exit 1 ;; \
     esac \
  && curl -fsSL "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-${node_arch}.tar.xz" -o /tmp/node.tar.xz \
  && tar -xJf /tmp/node.tar.xz -C /usr/local --strip-components=1 \
  && rm -f /tmp/node.tar.xz \
  && node --version && npm --version

# Install pinned Bun globally
RUN curl -fsSL https://bun.sh/install | BUN_INSTALL=/usr/local bash -s -- "bun-v${BUN_VERSION}" \
  && bun --version

# Create pinned non-root user (UID 10001): Claude Code refuses bypassPermissions as root
RUN groupadd -g 10001 runner \
  && useradd -m -u 10001 -g 10001 -d /home/runner -s /bin/bash runner \
  && mkdir -p /opt/muse /opt/hermes /proof-home \
  && chown -R 10001:10001 /opt/muse /opt/hermes /proof-home /home/runner

# Offline minimum-floor compatibility smoke target (Hermes v2026.8.3)
FROM base AS hermes-floor-smoke
ARG HERMES_REPO
ARG HERMES_FLOOR_COMMIT
RUN git init /opt/hermes/src \
  && git -C /opt/hermes/src remote add origin "${HERMES_REPO}" \
  && git -C /opt/hermes/src fetch --depth 1 origin "${HERMES_FLOOR_COMMIT}" \
  && git -C /opt/hermes/src checkout --detach FETCH_HEAD \
  && python3.12 -m venv /opt/hermes/venv \
  && /opt/hermes/venv/bin/pip install --no-cache-dir --upgrade pip \
  && /opt/hermes/venv/bin/pip install --no-cache-dir /opt/hermes/src \
  && ln -sf /opt/hermes/venv/bin/hermes /usr/local/bin/hermes \
  && chown -R 10001:10001 /opt/hermes

USER 10001:10001
ENV HOME=/home/runner
ENV PATH="/opt/hermes/venv/bin:/usr/local/bin:/usr/bin:/bin"
ENV HERMES_FLOOR_PIN="${HERMES_FLOOR_COMMIT}"
RUN hermes --version && hermes config path
WORKDIR /proof-home

# Default full harness-proof runtime (Hermes v2026.9.24 + Claude Code + Codex + Grok + Muse)
FROM base AS runtime
ARG HERMES_REPO
ARG HERMES_COMMIT

# Install Claude Code and Codex CLIs globally (approve postinstall for Claude native binary)
RUN npm install -g --foreground-scripts @anthropic-ai/claude-code @openai/codex \
  && if [ -f /usr/local/lib/node_modules/@anthropic-ai/claude-code/install.cjs ]; then \
       node /usr/local/lib/node_modules/@anthropic-ai/claude-code/install.cjs || true; \
     fi \
  && claude --version && codex --version

# Install Grok Build CLI as a standalone world-executable binary (no /root symlink)
RUN mkdir -p /opt/grok \
  && curl -fsSL https://x.ai/cli/install.sh | GROK_HOME=/opt/grok GROK_BIN_DIR=/opt/grok/bin bash \
  && install -m 0755 "$(readlink -f /opt/grok/bin/grok)" /usr/local/bin/grok \
  && rm -rf /opt/grok \
  && grok --version

# Install pinned Hermes Agent (v2026.9.24 / v0.21.5) under Python 3.12
RUN git init /opt/hermes/src \
  && git -C /opt/hermes/src remote add origin "${HERMES_REPO}" \
  && git -C /opt/hermes/src fetch --depth 1 origin "${HERMES_COMMIT}" \
  && git -C /opt/hermes/src checkout --detach FETCH_HEAD \
  && python3.12 -m venv /opt/hermes/venv \
  && /opt/hermes/venv/bin/pip install --no-cache-dir --upgrade pip \
  && /opt/hermes/venv/bin/pip install --no-cache-dir /opt/hermes/src \
  && ln -sf /opt/hermes/venv/bin/hermes /usr/local/bin/hermes \
  && chown -R 10001:10001 /opt/hermes

# Install and warm Muse Code CLI at build time as non-root runner
USER 10001:10001
ENV HOME=/home/runner
ENV PATH="/opt/hermes/venv/bin:/opt/muse:/usr/local/bin:/usr/bin:/bin"
ENV HERMES_PIN_COMMIT="${HERMES_COMMIT}"

RUN curl -fsSL https://dev.meta.ai/install.sh | MUSE_INSTALL_DIR=/opt/muse bash \
  && /opt/muse/muse --version \
  && hermes --version

ENV MUSE_NO_AUTO_UPDATE=1
WORKDIR /proof-home
