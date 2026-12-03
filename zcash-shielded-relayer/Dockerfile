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

# 1. Try downloading the latest prebuilt Linux x86_64/amd64 binary from GitHub Releases
#    (checks zingolabs/zingo-cli first, then zingolabs/zingolib).
# 2. If no prebuilt Linux binary asset exists, fall back to building from source:
#    tries zingolabs/zingo-cli first, then zingolabs/zingolib (bin/cli -> zingolib-cli).
RUN set -eux; \
  installed=0; \
  mkdir -p /tmp/zingo-dl; \
  for repo in "zingolabs/zingo-cli" "zingolabs/zingolib"; do \
    api_url="https://api.github.com/repos/${repo}/releases/latest"; \
    asset_url="$(curl -fsSL -H 'User-Agent: TrustPay/1.0' "${api_url}" 2>/dev/null \
      | jq -r '.assets[]? | select((.name | test("linux"; "i")) and (.name | test("x86_64|amd64"; "i")) and (.name | test("zingo"; "i"))) | .browser_download_url' \
      | head -n 1 || true)"; \
    if [ -n "${asset_url}" ]; then \
      echo "Downloading prebuilt binary from ${asset_url}"; \
      curl -fsSL -L "${asset_url}" -o /tmp/zingo-dl/asset; \
      case "${asset_url}" in \
        *.tar.gz|*.tgz) tar -xzf /tmp/zingo-dl/asset -C /tmp/zingo-dl ;; \
        *.zip) unzip -q -o /tmp/zingo-dl/asset -d /tmp/zingo-dl ;; \
        *) mv /tmp/zingo-dl/asset /tmp/zingo-dl/zingo-cli ;; \
      esac; \
      bin_path="$(find /tmp/zingo-dl -type f \( -name 'zingo-cli' -o -name 'zingolib-cli' \) | head -n 1 || true)"; \
      if [ -n "${bin_path}" ]; then \
        cp "${bin_path}" /usr/local/bin/zingo-cli; \
        chmod +x /usr/local/bin/zingo-cli; \
        if /usr/local/bin/zingo-cli --version; then \
          installed=1; \
          break; \
        fi; \
      fi; \
    fi; \
  done; \
  rm -rf /tmp/zingo-dl; \
  if [ "${installed}" -ne 1 ]; then \
    echo "No prebuilt Linux x86_64 release asset found; compiling from source..."; \
    if cargo install --git https://github.com/zingolabs/zingo-cli zingo-cli --locked 2>/dev/null; then \
      cp /usr/local/cargo/bin/zingo-cli /usr/local/bin/zingo-cli; \
    else \
      git clone --depth 1 https://github.com/zingolabs/zingolib.git /tmp/zingolib; \
      cd /tmp/zingolib; \
      rm -f rust-toolchain.toml; \
      cargo install --path bin/cli --locked --no-default-features --features nakednet-test-mode \
        || cargo install --path bin/cli --no-default-features --features nakednet-test-mode \
        || cargo install --path bin/cli --locked; \
      built_bin="$(find /usr/local/cargo/bin -maxdepth 1 -type f \( -name 'zingo-cli' -o -name 'zingolib-cli' \) | head -n 1)"; \
      cp "${built_bin}" /usr/local/bin/zingo-cli; \
      rm -rf /tmp/zingolib; \
    fi; \
    chmod +x /usr/local/bin/zingo-cli; \
    /usr/local/bin/zingo-cli --version; \
  fi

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
