FROM ubuntu:24.04

ENV DEBIAN_FRONTEND=noninteractive
ARG NODE_VERSION=24.22.3
ARG BUN_VERSION=1.4.4

RUN apt-get update && apt-get install -y --no-install-recommends \
    bash \
    ca-certificates \
    curl \
    git \
    unzip \
    xz-utils \
  && rm -rf /var/lib/apt/lists/*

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

# Create pinned non-root user (UID 10001): Claude Code refuses bypassPermissions as root
RUN groupadd -g 10001 runner \
  && useradd -m -u 10001 -g 10001 -d /home/runner -s /bin/bash runner \
  && mkdir -p /opt/muse /proof-home \
  && chown -R 10001:10001 /opt/muse /proof-home /home/runner

# Install and warm Muse Code CLI at build time as non-root runner
USER 10001:10001
ENV HOME=/home/runner
ENV PATH="/opt/muse:/usr/local/bin:/usr/bin:/bin"

RUN curl -fsSL https://dev.meta.ai/install.sh | MUSE_INSTALL_DIR=/opt/muse bash \
  && /opt/muse/muse --version

ENV MUSE_NO_AUTO_UPDATE=1
WORKDIR /proof-home
