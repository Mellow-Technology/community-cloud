# Cirrus's image: built with the pinned toolchain, run on distroless.
#
# The build caches Cargo's registry and target directory between
# builds with BuildKit cache mounts, which does what cargo-chef would
# without a second tool to pin. Rustls and ring mean the binary needs
# nothing from the system but libc, so the runtime image is
# distroless's "cc" variant, as a non-root user.
#
# The mailer (src/mailer) is in it too, as a second program run by a
# Deployment of its own.
FROM rust:1.99.0-slim-bookworm AS build
WORKDIR /src
COPY . .
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/src/target \
    cargo build --release --locked --bin cirrus --bin cirrus-mailer \
    && cp target/release/cirrus target/release/cirrus-mailer /

FROM gcr.io/distroless/cc-debian12:nonroot
COPY --from=build /cirrus /cirrus-mailer /usr/local/bin/
EXPOSE 8080 9443
ENTRYPOINT ["/usr/local/bin/cirrus"]
