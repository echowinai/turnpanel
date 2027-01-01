# Installing the local Director voice worker

This is the setup contract for [local voice](voice.md#local-voice). Provision the worker on the **server host** as the account that runs it. Use a private, trusted, writable directory outside member-controlled spaces. The executable, Node runtime, model files and their parent directories must be accessible to that account. The worker reads private pipes and never downloads anything, opens a microphone or saves audio. Submitted text still reaches the configured Director harness.

## Supported hosts

Use native Apple Silicon on macOS 14+ or Linux x86-64 or aarch64 with glibc 2.28+. Soprano and Silero run on CPU. English Parakeet TDT 0.6B v2 uses transcribe.cpp 0.6.0 with Metal on Apple silicon and CPU on Linux. No GPU driver is required on Linux. Use native Node 22+ and npm for setup, with curl for connected preparation. The tested toolchain is Node 24.24.0 and npm 11.21.3. Allow about 1.1 GiB for weights plus the native modules, cache and temporary space.

The standalone lock pins onnxruntime-node 1.31.1, transcribe-cpp 0.6.0 and Koffi 3.5.1. For both Linux architectures the highest required GLIBC symbols in the shipped ELF binaries are 2.28, 2.27 and 2.25 respectively. Provide libstdc++ with GLIBCXX_3.4.22 or newer and satisfy Node's own host requirements. These are binary requirements. Validate inference on the target machine with the installed tests below. The Linux native package includes Vulkan modules but recognition explicitly selects CPU.

## Connected preparation

From the root of a trusted checkout with workspace dependencies installed, run

```sh
pnpm --filter @turnpanel/config build
voice="$PWD/scripts/local-voice"
"$voice/setup.sh" --download
"$voice/run.sh" --check
```

Only `--download` enables connected preparation. It calls the built config module's `endpoint("modelCatalogue", loadServerConfig())` with the caller's environment and TOML file before fetching dependencies or models. A disabled endpoint, invalid configuration, `TURNPANEL_AIR_GAP=on`, npm offline mode or an offline environment flag (`HF_HUB_OFFLINE` or the legacy `UV_OFFLINE`) stops downloads. This standalone command cannot read the organization's database settings. For an air-gapped organization, prepare on a separate connected host. Server startup never runs setup.

Setup uses npm ci with lifecycle scripts, update checks and audit disabled. The worker has a separate package-lock.json so the same dependency graph installs outside the workspace. Only prebuilt bindings are supported. The [manifest](../../scripts/local-voice/SHA256SUMS) pins all six model files, including the original Silero VAD 6.2 graph downloaded directly from the catalogue. Setup checks hashes before replacing files. Review [NOTICE](../../scripts/local-voice/NOTICE), the model attribution and the bundled and dependency licenses before transfer.

## Clean offline install

On the connected preparation host, after successful setup, create a private bundle on a matching OS and architecture with the same Node and npm versions. Transfer the archive and the matching trusted worker sources and notices separately.

```sh
umask 077
"$voice/bundle.sh" > "$voice/../voice-bundle.tar"
```

The archive contains only the listed weights and npm content cache. On the target, with Node and npm installed from approved media, run in a fresh writable worker directory.

```sh
tar -xf ../voice-bundle.tar
./setup.sh --offline
./run.sh --check
node --test --test-concurrency=1 *.test.mjs
```

Offline is the default. It uses npm ci --offline with the worker's own cache and fails on missing or corrupt inputs. Never transfer the runtime symlink or installed node_modules. Prepare upgrades separately to avoid changing a running worker.

## Startup and integration

In source the executable is `scripts/local-voice/run.sh`. The package layout is `<prefix>/server/local-voice/run.sh`, beside `<prefix>/server/node_modules/@turnpanel/config`. Keep the worker directory structure and executable bits. Set `voice` to its absolute directory. A read-only distribution needs a writable private copy for offline installation. Online setup resolves the built source config at `../../packages/config/dist/index.js` or imports `@turnpanel/config` under `server/local-voice`. Offline setup and inference do not load the config package. Inference uses the Node executable recorded by setup, even with a minimal server PATH.

Setup invalidates `.runtime/ready` before upgrading and publishes it again only after all three models load and Parakeet completes a one-second silent warmup on the required device. Run `"$voice/run.sh" --check` as the server account. Exit zero with one stdout line, `soprano`, reports readiness. Failure means unavailable. This checks the platform, marker, Node version and path, source and lockfile fingerprints, model sizes and installed runtime file sizes. It does not rehash gigabytes or execute inference. Use setup for integrity checks and the synthetic tests for inference. Probe only the known worker layout. Custom executables can have their own protocol for startup arguments.

For a source server, from the repository root run

```sh
TURNPANEL_LOCAL_VOICE_WORKER="$voice/run.sh" pnpm dev
```

The server should discover ready workers only at the trusted source and package paths above. For a private copy or an explicit override, set `local_voice_worker` in TOML or `TURNPANEL_LOCAL_VOICE_WORKER` in the server environment to the absolute executable path before startup. To disable local voice, set `TURNPANEL_LOCAL_VOICE_WORKER=off`. Removing the override restores discovery. Start the installed server with its normal launcher. It owns the child process.

With organization voice enabled on localhost or HTTPS, press **Talk to Director**. That gesture starts the session directly. Read the first-use disclosure and grant microphone permission if the browser asks. There is no per-session app confirmation. Press **End** to release the microphone.

After updating worker sources, rerun setup before restarting the server. Earlier markers fail the check. Keep older installations private until cutover. In-place setup reuses verified model files and replaces only the worker's dependency tree and readiness state. An incomplete bundled launcher fails discovery even with an explicit path.

## Troubleshooting

- **Unavailable**. Run the check as the server account. Check the absolute path, execute and directory traversal permissions, the .runtime/node symlink and organization voice settings. A deployed script alone is insufficient.
- **Missing native binding**. Check the host architecture, platform versions and Node version. Rebuild the cache on a matching host. Use native arm64 on Mac.
- **Missing config module**. Build the source config package or check the packaged production dependency. Use offline setup for a standalone copy.
- **Missing or corrupt weights**. Restore the named file from a matching verified bundle or repeat connected preparation. Keep the ONNX decoder and its adjacent `.data` together. Never disable checksum checks.
- **Parakeet startup failed**. Check Metal access on the Mac or the CPU package for the Linux architecture. Repeat setup for the correct host. The launcher checks for the native library and binding. Only setup and worker startup exercise the backend.
- **No speech**. Run the synthetic tests first. Then check browser microphone permission, secure origin and local worker readiness. See [diagnostics](../../scripts/local-voice/README.md#silent-director-diagnostics) for timing and signal statistics.
