# Installing the local Director voice worker

This is the setup contract for [local voice](voice.md#local-voice). Provision the worker on the **server host** as the account that runs it. Use a private, trusted, writable directory outside member-controlled spaces. The executable, Python environment, model files and their parent directories must be accessible to that account. The worker reads private pipes and never downloads anything, opens a microphone or saves audio. Submitted text still reaches the configured Director harness.

## Supported hosts

Use native Apple Silicon on macOS 14+ or Linux x86-64 or aarch64 with glibc 2.28+. Soprano and Silero run on CPU. English Parakeet TDT 0.6B v2 uses transcribe.cpp 0.6.0 with Metal on Apple silicon and CPU on Linux. No GPU driver is required on Linux. Allow about 1.1 GiB for weights plus Python, wheel cache and temporary space. Use CPython 3.12 and uv (tested with 0.13.17). Online preparation also needs curl and Node from the build or server distribution.

## Connected preparation

From the root of a trusted checkout with workspace dependencies installed, run

```sh
pnpm --filter @turnpanel/config build
voice="$PWD/scripts/local-voice"
"$voice/setup.sh" --download
"$voice/run.sh" --check
```

Only `--download` permits network use. It first calls the built config module's `endpoint("modelCatalogue", loadServerConfig())` with the caller's environment and TOML file. A disabled endpoint, invalid configuration, `TURNPANEL_AIR_GAP=on`, `UV_OFFLINE=1` or `HF_HUB_OFFLINE=1` stops preparation before uv or curl. This standalone command cannot read the running organization's database settings. For an air-gapped organization, prepare on a separate connected host and transfer files. No online setup runs at server start.

Dependencies are pinned by version and wheel SHA-256 in the requirements files. The [model manifest](../../scripts/local-voice/SHA256SUMS) pins the model bytes. Setup reuses verified files, checks temporary downloads before replacement, extracts only the Silero graph from a hashed wheel and loads the pinned Q8_0 GGUF with the matching Python and native wheels. Review [NOTICE](../../scripts/local-voice/NOTICE), the CC BY 4.0 model attribution, Apache-2.0 and MIT license files and dependency licenses before transferring assets. Keep the models and virtual environment out of source control and distribution archives.

## Clean offline install

On a connected preparation host matching the target OS, architecture and Python, finish setup first. In the worker directory, with uv and Python 3.12 available, prepare the bundle in a new directory.

```sh
cd "$voice"
bundle="$PWD/../voice-bundle"
mkdir -p "$bundle/wheels"
uv run --no-project --python 3.12 --with pip python -m pip download --only-binary=:all: --require-hashes \
  -r requirements.txt -d "$bundle/wheels"
awk '{print "weights/" $2}' SHA256SUMS |
  tar -cf "$bundle/models.tar" -T -
```

Silero is already extracted. Do not transfer the virtual environment.

Transfer the trusted bundle and matching worker sources and notices. Install uv and Python 3.12 from approved offline media. From the target worker directory, with the bundle in the sibling directory shown above, run

```sh
bundle="$PWD/../voice-bundle"
tar -xf "$bundle/models.tar"
UV_NO_INDEX=1 UV_FIND_LINKS="$bundle/wheels" ./setup.sh --offline
./run.sh --check
.venv/bin/python -B -m unittest test_setup test_parakeet test_soprano
```

Offline is the default. It disables uv network and Python downloads, accepts cached wheels or a local wheelhouse and fails on missing or corrupt inputs. Repeat setup to recheck hashes and load models after upgrading. Prepare upgrades in a separate directory to avoid modifying a running worker.

## Startup and integration

In source the executable is `scripts/local-voice/run.sh`. The package layout is `<prefix>/server/local-voice/run.sh`, beside `<prefix>/server/node_modules/@turnpanel/config`. Keep the worker directory structure and executable bits. Set `voice` to its absolute directory. A read-only distribution needs a writable private copy for offline installation. Online setup resolves the built source config at `../../packages/config/dist/index.js` or imports `@turnpanel/config` under `server/local-voice`. Offline setup and inference need neither Node nor the config package.

Setup invalidates `.venv/ready` before upgrading and publishes it again only after all three models load and Parakeet completes a one-second silent warmup on the required device. Run `"$voice/run.sh" --check` as the server account. Exit zero with one stdout line, `soprano`, reports readiness. Failure means unavailable. This checks the platform, marker, interpreter path and required files. It does not rehash gigabytes or execute inference. Use setup for integrity checks and the synthetic tests for inference. Probe only the known worker layout. Custom executables can have their own protocol for startup arguments.

For a source server, from the repository root run

```sh
TURNPANEL_LOCAL_VOICE_WORKER="$voice/run.sh" pnpm dev
```

The server should discover ready workers only at the trusted source and package paths above. For a private copy or an explicit override, set `local_voice_worker` in TOML or `TURNPANEL_LOCAL_VOICE_WORKER` in the server environment to the absolute executable path before startup. To disable local voice, set `TURNPANEL_LOCAL_VOICE_WORKER=off`. Removing the override restores discovery. Start the installed server with its normal launcher. It owns the child process.

With organization voice enabled on localhost or HTTPS, press **Talk to Director**. That gesture starts the session directly. Read the first-use disclosure and grant microphone permission if the browser asks. There is no per-session app confirmation. Press **End** to release the microphone.

After updating worker sources, rerun setup before restarting the server. Earlier markers fail the check. Prepare a fresh worker with only the six manifest entries and the new wheelhouse. After cutover and verification, retire the old installation. In-place setup reuses verified files and leaves unlisted files alone. Remove only the retired recognizer file `weights/nano.onnx` after the old worker has stopped. Keep the Soprano and Silero files. An incomplete bundled launcher fails discovery even with an explicit path.

## Troubleshooting

- **Unavailable**. Run the check as the server account. Check the absolute path, execute and directory traversal permissions, the Python symlink and organization voice settings. A deployed script alone is insufficient.
- **No matching wheel**. Check `uname -sm`, `getconf GNU_LIBC_VERSION` on Linux, `sw_vers -productVersion` on Mac and Python 3.12. Rebuild the wheelhouse on a matching host. Use native arm64 on Mac.
- **Missing config module**. Build the source config package or check the packaged production dependency. Use offline setup for a standalone copy.
- **Missing or corrupt weights**. Restore the named file from a matching verified bundle or repeat connected preparation. Keep the ONNX decoder and its adjacent `.data` together. Never disable checksum checks.
- **Parakeet startup failed**. Check Metal access on the Mac or the CPU wheel for the Linux architecture. Repeat setup for the correct host. The launcher checks for the native library and binding. Only setup and worker startup exercise the backend.
- **No speech**. Run the synthetic tests first. Then check browser microphone permission, secure origin and local worker readiness. See [diagnostics](../../scripts/local-voice/README.md#silent-director-diagnostics) for timing and signal statistics.
