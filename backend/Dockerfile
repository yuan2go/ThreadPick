FROM rust:1-bookworm AS build
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY backend/Cargo.toml backend/openapi.json backend/
COPY backend/src backend/src
RUN cargo build --release --locked --bin threadpick

FROM debian:bookworm-slim
COPY --from=build /src/target/release/threadpick /usr/local/bin/threadpick
ENV THREADPICK_ADDR=0.0.0.0:8787
USER 65532:65532
EXPOSE 8787
ENTRYPOINT ["threadpick"]
