# WTG Live v2: one image with the server binary and the built web app (spec 16.1).
# Build from the repository root:  docker build -t wtg-live .

ARG RUST_VERSION=1.97
ARG NODE_VERSION=22

# Node is only needed to build the web app; its files are copied into the Rust build image.
FROM node:${NODE_VERSION}-bookworm-slim AS node

FROM rust:${RUST_VERSION}-bookworm AS build
COPY --from=node /usr/local /usr/local
RUN rustup target add wasm32-unknown-unknown \
 && cargo install wasm-bindgen-cli --version 0.2.130 --locked
WORKDIR /src
# Dependencies first, for layer caching.
COPY web/package.json web/package-lock.json* web/
RUN cd web && npm ci --no-audit --no-fund
COPY . .
ARG WTG_BUILD=docker
ENV WTG_BUILD=${WTG_BUILD}
RUN cd web && npm run build
RUN cargo build --release --locked -p wtg-server \
 && cp target/release/wtg-live-server /wtg-live-server

FROM debian:bookworm-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && useradd --system --uid 10001 --home /app wtg \
 && mkdir -p /app/data && chown wtg /app/data
WORKDIR /app
COPY --from=build /wtg-live-server /usr/local/bin/wtg-live-server
COPY --from=build /src/web/dist /app/web
ENV WTG_WEB_ROOT=/app/web \
    WTG_SECRET_FILE=/app/data/token.secret \
    WTG_HTTP_LISTEN=127.0.0.1:8080 \
    WTG_LOG_JSON=true
USER wtg
VOLUME /app/data
EXPOSE 8080/tcp 3478/udp
HEALTHCHECK --interval=30s --timeout=3s CMD ["wtg-live-server", "healthcheck"]
ENTRYPOINT ["wtg-live-server"]
CMD ["--config", "/app/config/wtg-live.toml"]
