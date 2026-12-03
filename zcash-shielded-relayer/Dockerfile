# =============================================================================
# Stage 1: Build zingo-cli (ZingoLabs Rust Orchard/Sapling lightwallet engine)
# =============================================================================
FROM rust:1.83-slim-bookworm AS builder

RUN apt-get update && apt-get install -y --no-install-recommends \
    build-essential \
    ca-certificates \
    clang \
    cmake \
    curl \
    git \
    libssl-dev \
    pkg-config \
    protobuf-compiler \
  && rm -rf /var/lib/apt/lists/*

# Install zingo-cli from official ZingoLabs repository (locked first, fallback unlocked)
RUN cargo install --git https://github.com/zingolabs/zingolib zingo-cli --locked \
  || cargo install --git https://github.com/zingolabs/zingolib zingo-cli

# =============================================================================
# Stage 2: Minimal Node.js 20 HTTP Relayer Runtime
# =============================================================================
FROM node:20-bookworm-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    libssl3 \
  && rm -rf /var/lib/apt/lists/*

COPY --from=builder /usr/local/cargo/bin/zingo-cli /usr/local/bin/zingo-cli

WORKDIR /app

COPY package.json ./
RUN npm install --omit=dev

COPY server.js ./

# Hugging Face Spaces runs containers with UID 1000; ensure wallet dir is writable
RUN mkdir -p /data/testnet /data/mainnet && chmod -R 777 /data

ENV NODE_ENV=production
ENV PORT=7860
ENV ZINGO_BIN=/usr/local/bin/zingo-cli
ENV ZINGO_DATA_DIR=/data

EXPOSE 7860

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD curl -fsS http://127.0.0.1:${PORT}/health || exit 1

CMD ["node", "server.js"]
