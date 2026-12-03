# Builds tp-guest into dist/tp-guest-<os>-<arch>, and the container helper into dist/turnpanel-sandbox-linux-<arch>.
#   make          VM binaries and container helpers (linux/arm64, linux/amd64) and this machine's own binary
#   make host     only this machine's binary (host mode for HostProcessRuntime)
#   make test     go vet and go test
GO      ?= go
HOST_OS := $(shell $(GO) env GOOS)
HOST_ARCH := $(shell $(GO) env GOARCH)
EXT     := $(if $(filter windows,$(HOST_OS)),.exe,)
LDFLAGS := -s -w

.PHONY: all host linux-arm64 linux-amd64 test clean

all: linux-arm64 linux-amd64 host

# Static: no libc, so the binary runs on Alpine's musl and in an empty initramfs.
linux-arm64:
	CGO_ENABLED=0 GOOS=linux GOARCH=arm64 $(GO) build -trimpath -ldflags "$(LDFLAGS)" -o dist/tp-guest-linux-arm64 ./cmd/tp-guest
	CGO_ENABLED=0 GOOS=linux GOARCH=arm64 $(GO) build -trimpath -ldflags "$(LDFLAGS)" -o dist/turnpanel-sandbox-linux-arm64 ./cmd/turnpanel-sandbox

linux-amd64:
	CGO_ENABLED=0 GOOS=linux GOARCH=amd64 $(GO) build -trimpath -ldflags "$(LDFLAGS)" -o dist/tp-guest-linux-amd64 ./cmd/tp-guest
	CGO_ENABLED=0 GOOS=linux GOARCH=amd64 $(GO) build -trimpath -ldflags "$(LDFLAGS)" -o dist/turnpanel-sandbox-linux-amd64 ./cmd/turnpanel-sandbox

host:
	CGO_ENABLED=0 $(GO) build -trimpath -ldflags "$(LDFLAGS)" -o dist/tp-guest-$(HOST_OS)-$(HOST_ARCH)$(EXT) ./cmd/tp-guest

test:
	$(GO) vet ./... && $(GO) test ./...

clean:
	rm -rf dist
