# syntax=docker/dockerfile:1.7
#
# The TurnPanel image (docs/specs/distribution.md section 1): Debian slim, Node LTS, tini as PID 1,
# uid 1000, Chromium for the Super Space browser, llama-server, the server, UI, CLI, guest agent and vmm.
# Build from the repository root, for one or both platforms:
#
#   docker buildx build -f packaging/docker/Dockerfile --platform linux/amd64,linux/arm64 -t turnpanel:dev .
#
# Layout inside the image (the server finds the UI at ../../ui/dist from server/dist/main.js):
#   /opt/turnpanel/server/   the server and its production node_modules
#   /opt/turnpanel/ui/dist   the web UI
#   /opt/turnpanel/cli/      the CLI
#   /opt/turnpanel/bin/      turnpanel-vmm, gvproxy, tp-guest-linux-*, llama-server, restic, turnpanel (CLI launcher)
#   /opt/turnpanel/lib/      libkrun and libkrunfw
#   /opt/turnpanel/addon/    the bundled, signed TurnPanel add-on (official builds only; addon.md section 2)

ARG NODE_VERSION=24
ARG DEBIAN=bookworm
ARG PNPM_VERSION=12.26.0
ARG GO_VERSION=1.27.5
ARG RUST_VERSION=1.99
# Pinned sources for the pieces Debian does not package. Bump with a release; Renovate watches none of these.
ARG LIBKRUN_VERSION=1.19.7
ARG LIBKRUNFW_VERSION=5.6.2
ARG LLAMA_CPP_TAG=b11765
# Keep in step with GVPROXY_VERSION in the private release workflow (the Mac app's copy).
ARG GVPROXY_VERSION=0.8.9
# The Linux tarball's web server in front of TurnPanel (reaching.md section 2).
ARG CADDY_VERSION=2.11.7

# ---------------------------------------------------------------- JavaScript: server, UI, CLI
FROM node:${NODE_VERSION}-${DEBIAN}-slim AS js
ARG PNPM_VERSION
RUN npm install --global pnpm@${PNPM_VERSION}
WORKDIR /src
COPY . .
RUN --mount=type=cache,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile && pnpm build
# `deploy` writes each package with only its production dependencies. Run per target platform (buildx does
# this under QEMU or on a native runner) so native modules such as sqlite-vec and sharp match the image.
RUN pnpm --filter @turnpanel/server --prod deploy /out/server \
 && pnpm --filter @turnpanel/cli --prod deploy /out/cli \
 && node packaging/scripts/deploy-app.mjs /out --voice-only \
 && mkdir -p /out/ui && cp -r apps/ui/dist /out/ui/dist

# ---------------------------------------------------------------- Go: the guest agent, both CPUs
FROM --platform=$BUILDPLATFORM golang:${GO_VERSION}-${DEBIAN} AS guest
WORKDIR /src/apps/guest-agent
COPY apps/guest-agent/ ./
RUN make linux-arm64 linux-amd64

# ---------------------------------------------------------------- Go: gvproxy, the network of every space VM
# Pure Go, so it is cross-built for the target CPU. Without it no space VM starts (space-runtime.md).
FROM --platform=$BUILDPLATFORM golang:${GO_VERSION}-${DEBIAN} AS gvproxy
ARG GVPROXY_VERSION
ARG TARGETARCH
# hadolint ignore=DL3003 # cd inside the RUN, so the sources are deleted in the layer that made them.
RUN git clone --depth 1 --branch v${GVPROXY_VERSION} https://github.com/containers/gvisor-tap-vsock /tmp/gvtap \
 && cd /tmp/gvtap && CGO_ENABLED=0 GOOS=linux GOARCH=${TARGETARCH} \
    go build -trimpath -ldflags "-s -w" -o /out/gvproxy ./cmd/gvproxy \
 && rm -rf /tmp/gvtap /root/.cache/go-build /go/pkg/mod

# ---------------------------------------------------------------- Go: Caddy, the Linux tarball's web server
# Ports 80 and 443 in front of TurnPanel for HTTPS on your own domain (reaching.md section 2). Pure Go, cross-built.
FROM --platform=$BUILDPLATFORM golang:${GO_VERSION}-${DEBIAN} AS caddy
ARG CADDY_VERSION
ARG TARGETARCH
# hadolint ignore=DL3003 # cd inside the RUN, so the sources are deleted in the layer that made them.
RUN git clone --depth 1 --branch v${CADDY_VERSION} https://github.com/caddyserver/caddy /tmp/caddy \
 && cd /tmp/caddy/cmd/caddy && CGO_ENABLED=0 GOOS=linux GOARCH=${TARGETARCH} \
    go build -trimpath -ldflags "-s -w" -o /out/caddy . \
 && rm -rf /tmp/caddy /root/.cache/go-build /go/pkg/mod

# ---------------------------------------------------------------- restic, the backup engine
# restic's own release binary for the target CPU (backups.md section 2), pinned with its SHA-256 in
# packaging/restic.lock.json and checked by scripts/bundle-restic.mjs, which also runs it to see the version.
FROM node:${NODE_VERSION}-${DEBIAN}-slim AS restic
ARG TARGETARCH
# hadolint ignore=DL3008 # Debian's versions are left floating so the image takes its security updates.
RUN apt-get update && apt-get install -y --no-install-recommends bzip2 ca-certificates \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /src
COPY scripts/bundle-restic.mjs scripts/
COPY packaging/restic.lock.json packaging/
RUN case "$TARGETARCH" in amd64) p=linux-x64 ;; arm64) p=linux-arm64 ;; *) echo "unsupported $TARGETARCH" >&2; exit 1 ;; esac \
 && node scripts/bundle-restic.mjs --out /out --platforms "$p"

# ---------------------------------------------------------------- GitHub CLI, for server-managed browser sign-in
FROM node:${NODE_VERSION}-${DEBIAN}-slim AS github-cli
ARG TARGETARCH
# hadolint ignore=DL3008 # Use Debian security updates within the pinned base release.
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates tar \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /src
COPY scripts/bundle-github-cli.mjs scripts/
COPY packaging/github-cli.lock.json packaging/
RUN case "$TARGETARCH" in amd64) p=linux-x64 ;; arm64) p=linux-arm64 ;; *) exit 1 ;; esac \
 && node scripts/bundle-github-cli.mjs --out /out --platform "$p"

# ---------------------------------------------------------------- libkrun, libkrunfw and turnpanel-vmm
# Built for the target platform (natively or under QEMU) because vmm links libkrun. libkrunfw builds a
# Linux kernel and is slow; the build cache keeps this stage for official builds. Every stage
# here deletes its sources and build trees in the step that made them, so the cached layers hold only what
# later stages copy out: a smaller cache is quicker to restore and to save. The kernel source for the sources bundle
# comes from the same tag (packaging/scripts/sources-bundle.sh).
FROM rust:${RUST_VERSION}-${DEBIAN} AS vmm
ARG LIBKRUN_VERSION
ARG LIBKRUNFW_VERSION
# hadolint ignore=DL3008 # Debian's versions are left floating so the image takes its security updates.
RUN apt-get update && apt-get install -y --no-install-recommends \
      build-essential git curl ca-certificates bc flex bison libelf-dev libssl-dev python3 python3-pyelftools \
      patchelf pkg-config clang libclang-dev cpio \
 && rm -rf /var/lib/apt/lists/*
# libkrunfw is built with TurnPanel's kernel patches (packaging/libkrunfw/README.md) by the script every libkrunfw
# build uses; it deletes its sources itself. The arm64 kernel config needs cpio (kernel headers archive).
COPY packaging/scripts/build-libkrunfw.sh /src/packaging/scripts/
COPY packaging/libkrunfw/patches/ /src/packaging/libkrunfw/patches/
RUN /src/packaging/scripts/build-libkrunfw.sh install v${LIBKRUNFW_VERSION} /opt/krun
# libkrun needs BLK and NET: turnpanel-vmm attaches disks (krun_add_disk3) and its network (krun_add_net_unixgram).
# hadolint ignore=DL3003 # cd inside the RUN, so the sources are deleted in the layer that made them.
RUN git clone --depth 1 --branch v${LIBKRUN_VERSION} https://github.com/containers/libkrun /tmp/libkrun \
 && cd /tmp/libkrun && make -j"$(nproc)" BLK=1 NET=1 && make install BLK=1 NET=1 PREFIX=/opt/krun \
 && cd / && rm -rf /tmp/libkrun /usr/local/cargo/registry
WORKDIR /src/apps/vmm
COPY apps/vmm/ ./
# On Debian, libkrunfw installs to lib/<cpu>-linux-gnu and libkrun to lib64, so both are found wherever they are;
# a build without libkrunfw (the VM's kernel) shipped once and no space could start. libkrun opens libkrunfw by
# name when a VM starts, so libkrun is given its own folder to look in ($ORIGIN): the vmm's own search path
# isn't used for that.
# hadolint ignore=SC2016 # '$ORIGIN' is patchelf's own token and must reach it unexpanded.
RUN LIBKRUN_LIB_DIR=/opt/krun/lib64 cargo build --release \
 && mkdir -p /out/bin /out/lib \
 && cp target/release/turnpanel-vmm /out/bin/ \
 && find /opt/krun -name 'libkrun*.so*' -exec cp -a {} /out/lib/ \; \
 && for f in /out/lib/libkrun.so.*; do [ -L "$f" ] || patchelf --set-rpath '$ORIGIN' "$f"; done \
 && { ls /out/lib/libkrunfw.so.* >/dev/null 2>&1 || { echo "libkrunfw wasn't found under /opt/krun" >&2; exit 1; }; } \
 && rm -rf target /usr/local/cargo/registry

# ---------------------------------------------------------------- llama-server
FROM debian:${DEBIAN}-slim AS llama
ARG LLAMA_CPP_TAG
# hadolint ignore=DL3008 # Debian's versions are left floating so the image takes its security updates.
RUN apt-get update && apt-get install -y --no-install-recommends build-essential cmake git ca-certificates \
 && rm -rf /var/lib/apt/lists/*
RUN git clone --depth 1 --branch ${LLAMA_CPP_TAG} https://github.com/ggml-org/llama.cpp /tmp/llama.cpp \
 && cmake -S /tmp/llama.cpp -B /tmp/build -DCMAKE_BUILD_TYPE=Release -DBUILD_SHARED_LIBS=OFF \
      -DLLAMA_OPENSSL=OFF -DLLAMA_USE_PREBUILT_UI=OFF \
 && cmake --build /tmp/build --target llama-server -j"$(nproc)" \
 && mkdir -p /out/bin && cp /tmp/build/bin/llama-server /out/bin/ \
 && rm -rf /tmp/llama.cpp /tmp/build

# ---------------------------------------------------------------- the Linux tarball
# Not part of the image. Built on the same Debian as the image so the tarball runs on any Linux with that glibc
# (2.36) or newer, with native modules that match it. One CPU per build:
#
#   docker buildx build -f packaging/docker/Dockerfile --platform linux/amd64 --target linux-tarball \
#     --build-arg VERSION=<version> --output type=local,dest=dist .
FROM js AS linux-tarball-build
ARG VERSION=dev
ARG TARGETARCH
COPY --from=guest /src/apps/guest-agent/dist/ apps/guest-agent/dist/
COPY --from=vmm /out/bin/turnpanel-vmm apps/vmm/dist/turnpanel-vmm
COPY --from=vmm /out/lib/ apps/vmm/dist/lib/
COPY --from=gvproxy /out/gvproxy /tmp/gvproxy
COPY --from=caddy /out/caddy /tmp/caddy
COPY --from=llama /out/bin/llama-server /tmp/llama-server
COPY --from=restic /out/bin/restic /tmp/restic
COPY --from=github-cli /out/bin/gh /tmp/gh
COPY --from=github-cli /out/bin/gh.LICENSE /tmp/gh.LICENSE
# The node binary is self-contained; the tarball carries it as node/bin/node, with npm beside it: agents such as
# Claude Code and Codex install with npm into the Computer space, and the server puts this folder on its PATH.
RUN --mount=type=cache,target=/root/.local/share/pnpm/store \
    mkdir -p /tmp/node/bin /tmp/node/lib/node_modules && cp /usr/local/bin/node /tmp/node/bin/ \
 && cp -a /usr/local/lib/node_modules/npm /tmp/node/lib/node_modules/ \
 && ln -s ../lib/node_modules/npm/bin/npm-cli.js /tmp/node/bin/npm \
 && ln -s ../lib/node_modules/npm/bin/npx-cli.js /tmp/node/bin/npx \
 && case "$TARGETARCH" in amd64) cpu=x64 ;; arm64) cpu=arm64 ;; *) echo "unsupported $TARGETARCH" >&2; exit 1 ;; esac \
 && LLAMA_SERVER=/tmp/llama-server GVPROXY=/tmp/gvproxy CADDY=/tmp/caddy RESTIC=/tmp/restic GITHUB_CLI=/tmp/gh NOTICES_FILE=notices/NOTICES.md \
    packaging/scripts/build-linux-tarball.sh "$VERSION" "$cpu" /tmp/node

FROM scratch AS linux-tarball
COPY --from=linux-tarball-build /src/dist/turnpanel-*-linux-*.tar.gz /

# ---------------------------------------------------------------- the image
FROM node:${NODE_VERSION}-${DEBIAN}-slim
ARG TARGETARCH
ARG VERSION=dev
LABEL org.opencontainers.image.source="https://github.com/echowinai/turnpanel" \
      org.opencontainers.image.title="TurnPanel" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.licenses="Apache-2.0"

# hadolint ignore=DL3008 # Debian's versions are left floating so the image takes its security updates.
RUN apt-get update && apt-get install -y --no-install-recommends \
      tini ca-certificates curl git chromium fonts-liberation libgomp1 libcurl4 \
 && rm -rf /var/lib/apt/lists/* \
 # The base image's uid 1000 is the stock "node" user; rename it so ownership reads clearly.
 && usermod -l turnpanel -d /home/turnpanel -m node && groupmod -n turnpanel node \
 && mkdir -p /data && chown 1000:1000 /data

COPY --from=js /out/server /opt/turnpanel/server
COPY --from=js /out/ui /opt/turnpanel/ui
COPY --from=js /out/cli /opt/turnpanel/cli
COPY --from=guest /src/apps/guest-agent/dist/tp-guest-linux-* /opt/turnpanel/bin/
COPY --from=vmm /out/bin/ /opt/turnpanel/bin/
COPY --from=vmm /out/lib/ /opt/turnpanel/lib/
COPY --from=gvproxy /out/gvproxy /opt/turnpanel/bin/
COPY --from=llama /out/bin/llama-server /opt/turnpanel/bin/
COPY --from=restic /out/bin/restic /opt/turnpanel/bin/
COPY --from=github-cli /out/bin/ /opt/turnpanel/bin/
# The signed add-on for this CPU, put in addon-bundle/<amd64|arm64>/addon by the release workflow
# (scripts/bundle-addon.mjs). A build without it (a local or source build) simply has none.
COPY addon-bundle/ /tmp/addon-bundle/
RUN if [ -d "/tmp/addon-bundle/${TARGETARCH}/addon" ]; then cp -a "/tmp/addon-bundle/${TARGETARCH}/addon" /opt/turnpanel/addon; fi \
 && rm -rf /tmp/addon-bundle
COPY packaging/docker/seccomp.json /usr/share/turnpanel/seccomp.json
RUN printf '#!/bin/sh\nexec node /opt/turnpanel/cli/dist/main.js "$@"\n' > /opt/turnpanel/bin/turnpanel \
 && chmod 0755 /opt/turnpanel/bin/turnpanel

# Computer's browser is the image's own Chromium (browser.md section 1), so the server doesn't download one.
ENV TURNPANEL_IN_DOCKER=1 \
    TURNPANEL_DATA_DIR=/data \
    TURNPANEL_SUPER_SPACE_BROWSER=/usr/bin/chromium \
    NODE_ENV=production \
    PATH=/opt/turnpanel/bin:$PATH \
    LD_LIBRARY_PATH=/opt/turnpanel/lib

USER 1000:1000
WORKDIR /data
VOLUME ["/data"]
EXPOSE 7337

# Starts the Node server directly: the server restarts engines and VMs it owns, tini reaps the rest.
# hadolint ignore=DL3025 # Shell form so `|| exit 1` turns any curl failure into Docker's "unhealthy" (1); curl's own codes include 2, which Docker reserves.
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD curl --fail --silent --show-error http://127.0.0.1:7337/api/v1/health || exit 1

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "/opt/turnpanel/server/dist/main.js"]
