# =============================================================================
# Stage 1: Install or compile zingo-cli (zingolib-cli) for Linux x86_64
# =============================================================================
FROM rust:1-slim-bookworm AS builder

RUN apt-get update && apt-get install -y --no-install-recommends \
    build-essential \
    ca-certificates \
    clang \
    cmake \
    curl \
    git \
    jq \
    libclang-dev \
    libsqlite3-dev \
    libssl-dev \
    pkg-config \
    protobuf-compiler \
    unzip \
  && rm -rf /var/lib/apt/lists/*

# Keep Cargo build memory bounded on container builders (e.g. Railway)
ENV CARGO_BUILD_JOBS=2
ENV CARGO_PROFILE_RELEASE_LTO=false
ENV RUSTUP_TOOLCHAIN=stable

# Pinned zingolabs/zingolib revision verified for Phase 1.5 sync status / stop / save lifecycle
ARG ZINGOLIB_COMMIT=423a99a7f31ae5998e73db85406695bbb0502ed8

# Compile zingo-cli (bin/cli -> zingolib-cli) deterministically from the pinned zingolib commit
RUN set -eux; \
  echo "Compiling pinned zingolabs/zingolib (${ZINGOLIB_COMMIT}) from source..."; \
  mkdir -p /tmp/zingolib; \
  cd /tmp/zingolib; \
  git init; \
  git remote add origin https://github.com/zingolabs/zingolib.git; \
  git fetch --depth 1 origin "${ZINGOLIB_COMMIT}"; \
  git checkout --detach FETCH_HEAD; \
  rm -f rust-toolchain.toml; \
  cargo install --path bin/cli --locked --no-default-features --features nakednet-test-mode; \
  built_bin="$(find /usr/local/cargo/bin -maxdepth 1 -type f \( -name 'zingo-cli' -o -name 'zingolib-cli' \) | head -n 1)"; \
  test -n "${built_bin}"; \
  cp "${built_bin}" /usr/local/bin/zingo-cli; \
  rm -rf /tmp/zingolib; \
  chmod +x /usr/local/bin/zingo-cli; \
  /usr/local/bin/zingo-cli --version

# =============================================================================
# Stage 2: Minimal Node.js 20 HTTP Relayer Runtime
# =============================================================================
FROM node:20-bookworm-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    libsqlite3-0 \
    libssl3 \
    util-linux \
  && rm -rf /var/lib/apt/lists/*

COPY --from=builder /usr/local/bin/zingo-cli /usr/local/bin/zingo-cli
RUN ln -sf /usr/local/bin/zingo-cli /usr/local/bin/zingolib-cli \
  && /usr/local/bin/zingo-cli --help >/dev/null

WORKDIR /app

COPY package.json ./
RUN npm install --omit=dev

COPY server.js ./

# Hugging Face Spaces & Railway non-root UID compatibility
RUN mkdir -p /data/zcash/testnet /data/zcash/mainnet && chmod -R 777 /data

ENV NODE_ENV=production
ENV PORT=7860
ENV ZINGO_BIN=/usr/local/bin/zingo-cli
ENV ZCASH_DATA_DIR=/data/zcash

EXPOSE 7860

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD curl -fsS http://127.0.0.1:${PORT}/health || exit 1

CMD ["node", "server.js"]
