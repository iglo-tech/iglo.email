# The official image wraps the release executable of the image's architecture (D3, D89). The
# release workflow builds and verifies one executable per architecture and puts
# them at dist/docker/<amd64|arm64>/iglo.email before a multi-arch build. To build locally for the
# host's architecture:
#
#   bun run build && install -D -m 0755 dist/iglo.email dist/docker/amd64/iglo.email   # or arm64
#   docker build --build-arg VERSION=dev -t iglo.email .
#
# Base images are pinned by digest; Renovate updates them.

# All RUN steps use the build host, so the arm64 image needs no emulation.
FROM --platform=$BUILDPLATFORM debian:12-slim@sha256:734a72b3d6142a71993b4bc580ca01d8ca687f77a2c422d96a961d3376b179bc AS data
RUN install -d -o 65532 -g 65532 -m 0700 /data

# A small HTTP-only curl linked against the runtime's glibc. No shell, proxy or TLS dependencies.
FROM data AS client
ARG BUILDARCH
ARG TARGETARCH
RUN case "$TARGETARCH" in \
      amd64) host=x86-64-linux-gnu ;; arm64) host=aarch64-linux-gnu ;; *) exit 1 ;; \
    esac && \
    if [ "$BUILDARCH" = "$TARGETARCH" ]; then tools="gcc libc6-dev"; \
    else tools="gcc-$host libc6-dev-$TARGETARCH-cross"; fi && \
    apt-get update && apt-get install -y --no-install-recommends make $tools
ADD --checksum=sha256:879678355aba249bff88332d297dae28c606dbd435720faa52d166c2abf15ef4 \
    https://curl.se/download/curl-8.24.0.tar.gz /curl.tar.gz
WORKDIR /curl
RUN --network=none tar -xzf /curl.tar.gz --strip-components=1 && \
    case "$TARGETARCH" in amd64) host=x86_64-linux-gnu ;; arm64) host=aarch64-linux-gnu ;; esac && \
    CFLAGS="-Os" LDFLAGS="-s" ./configure --host="$host" --disable-shared --without-ssl \
      --without-libpsl --without-zlib --disable-manual --disable-docs --disable-proxy \
      --disable-ftp --disable-file --disable-ipfs --disable-ldap --disable-ldaps --disable-rtsp \
      --disable-dict --disable-telnet --disable-tftp --disable-pop3 --disable-imap --disable-smtp \
      --disable-gopher --disable-mqtt --disable-websockets --disable-alt-svc \
      --disable-unix-sockets --disable-cookies --disable-http-auth && \
    make -j2

# glibc, libstdc++ and CA certificates, no shell. 65532 is its non-root user.
FROM gcr.io/distroless/cc-debian12@sha256:9dac0a79194e45a7da0158a9c6da57b217585af0786db3845d1f0ec1a0dd182f
ARG TARGETARCH
ARG VERSION=dev
ARG REVISION=unknown
LABEL org.opencontainers.image.title="iglo.email" \
      org.opencontainers.image.source="https://github.com/iglo-tech/iglo.email" \
      org.opencontainers.image.licenses="AGPL-3.0" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.revision="${REVISION}"
COPY --from=data --chown=65532:65532 /data /data
COPY --from=client /curl/src/curl /usr/local/bin/curl
COPY --from=client /curl/COPYING /curl/docs/THANKS /usr/share/doc/curl/
COPY --chmod=0755 dist/docker/${TARGETARCH}/iglo.email /usr/local/bin/iglo.email
USER 65532:65532
WORKDIR /data
# The server must listen on all interfaces inside the container; publish the port to the host
# only where it should be reachable. Set IGLO_EMAIL_ROOT_URL to the public URL.
ENV IGLO_EMAIL_DATA_DIR=/data \
    IGLO_EMAIL_IMAGE_HEALTHCHECK=1 \
    IGLO_EMAIL_HOST=0.0.0.0 \
    IGLO_EMAIL_PORT=9000
VOLUME /data
EXPOSE 9000
# The listener includes flag overrides and the port the OS picked for --port 0.
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
    CMD ["/usr/local/bin/curl", "-q", "-fsS", "--max-time", "3", "--variable", "listener@/dev/shm/iglo.email-listener", "--expand-url", "http://{{listener}}/health"]
ENTRYPOINT ["/usr/local/bin/iglo.email"]
CMD ["serve"]
