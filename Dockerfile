# Builds the game and its server from source, then keeps only what runs.
FROM debian:trixie-slim AS build
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates clang curl git lld && rm -rf /var/lib/apt/lists/*
# Blood checks the download against its published checksums.
RUN curl -fsSL https://blood-lang.org/install.sh | sh -s -- --version 0.0.26
ENV PATH="/root/.blood/bin:${PATH}"
WORKDIR /src
COPY server/package.blood server/package.lock server/
RUN cd server && blood pkg fetch
COPY . .
RUN ./build.sh server

FROM debian:trixie-slim
RUN useradd --uid 10001 --no-create-home bloody && mkdir /data && chown bloody /data
WORKDIR /app
COPY --from=build /src/build/server ./server
COPY --from=build /src/web ./web
USER bloody
ENV PORT=8080 DATA_DIR=/data WEB_DIR=/app/web
VOLUME /data
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s CMD ["bash", "-c", "exec 3<>/dev/tcp/127.0.0.1/$PORT && printf 'GET /api/hello HTTP/1.1\\r\\nHost: localhost\\r\\nConnection: close\\r\\n\\r\\n' >&3 && grep -q '\"ok\":true' <&3"]
CMD ["./server"]
