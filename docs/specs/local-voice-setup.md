# Installing the local Director voice worker

This is the setup contract for [local voice](voice.md#local-voice). Provision the worker on the **server host** as the account that runs it. Use a private, trusted, writable directory outside member-controlled spaces. The executable, Python environment, model files and their parent directories must be accessible to that account. The worker reads private pipes and never downloads anything, opens a microphone or saves audio. Submitted text still reaches the configured Director harness.

## Supported hosts

| Host | Soprano, Silero and Cohere Nano | Optional Trelis |
| --- | --- | --- |
| Apple Silicon, native arm64 | macOS 14+ | MLX Metal |
| Linux x86-64 or aarch64 | glibc 2.28+ | glibc 2.35+, MLX CPU with system OpenBLAS or matching CUDA backend |

Use CPython 3.12 and uv (tested with 0.13.17). Online preparation also needs curl and Node from the build or server distribution. Linux CPU Trelis requires `libopenblas.so.0` (`libopenblas0-pthread` on Ubuntu). The base install runs entirely on CPU without MLX, OpenBLAS preload, PyTorch or Transformers. Allow about 1 GiB for base weights, or 4 GiB for both voices including conversion, plus Python, wheel cache and temporary space. CUDA wheels require additional disk space and a compatible NVIDIA driver. Linux wheel resolution covers both architectures. Verify inference and GPU compatibility on the target host before enabling voice.

## Connected preparation

From the root of a trusted checkout with workspace dependencies installed, run

```sh
pnpm --filter @turnpanel/config build
voice="$PWD/scripts/local-voice"
"$voice/setup.sh" --download
"$voice/run.sh" --check
```

Only `--download` permits network use. It first calls the built config module's `endpoint("modelCatalogue", loadServerConfig())` with the caller's environment and TOML file. A disabled endpoint, invalid configuration, `TURNPANEL_AIR_GAP=on`, `UV_OFFLINE=1` or `HF_HUB_OFFLINE=1` stops preparation before uv or curl. This standalone command cannot read the running organization's database settings. For an air-gapped organization, prepare on a separate connected host and transfer files. No online setup runs at server start.

Use one profile per invocation. With no profile, a new installation gets Soprano and an existing full installation retains its backend. Use `--soprano-only` explicitly for the smaller installation. Use `--trelis` or `cpu` for both voices with Metal on Mac or CPU on Linux. Linux also accepts `cuda12` or `cuda13` in place of `cpu`. For example, `"$voice/setup.sh" --download --trelis` adds Trelis. Conflicting MLX backend wheels share a library path. To change backends use a fresh installation directory. Setup refuses to remove an existing backend.

Dependencies are pinned by version and wheel SHA-256 in the requirements files. The [model manifest](../../scripts/local-voice/SHA256SUMS) pins the model bytes. Setup reuses verified files, checks temporary downloads before replacement, extracts only the Silero graph from a hashed wheel and uses the embedded Nano tokenizer. Trelis conversion runs locally with network access disabled in Hugging Face libraries. Review [NOTICE](../../scripts/local-voice/NOTICE), the Apache-2.0 and MIT license files and dependency licenses before transferring assets. Keep the models and virtual environment out of source control and distribution archives.

## Clean offline install

On a connected preparation host matching the target OS, architecture, Python and backend, finish setup first. In the worker directory, with uv and Python 3.12 available, prepare the base bundle in a new directory.

```sh
cd "$voice"
bundle="$PWD/../voice-bundle"
mkdir -p "$bundle/wheels"
uv run --no-project --python 3.12 --with pip python -m pip download --only-binary=:all: --require-hashes \
  -r requirements.txt -d "$bundle/wheels"
awk '$2 !~ /^(trelis-src|decoder)\// {print "weights/" $2}' SHA256SUMS |
  tar -cf "$bundle/models.tar" -T -
```

For both voices, also pass `-r trelis-requirements.txt` to pip and, on Linux, one of `-r cpu-requirements.txt`, `-r cuda12-requirements.txt` or `-r cuda13-requirements.txt`. Replace the awk expression with `'{print "weights/" $2}'` to include every source file. Silero is already extracted. Do not transfer the virtual environment or converted Trelis output.

Transfer the trusted bundle and matching worker sources and notices. Install uv and Python 3.12 from approved offline media. From the target worker directory, with the bundle in the sibling directory shown above, run

```sh
bundle="$PWD/../voice-bundle"
tar -xf "$bundle/models.tar"
UV_NO_INDEX=1 UV_FIND_LINKS="$bundle/wheels" ./setup.sh --offline
./run.sh --check
.venv/bin/python -B -m unittest test_setup test_speech_detector test_soprano
```

Append the same full profile to the setup command if applicable. Offline is the default. It disables uv network and Python downloads, accepts cached wheels or a local wheelhouse and fails on missing or corrupt inputs. Repeat setup with the same profile to recheck hashes and load models after upgrading. Prepare upgrades in a separate directory to avoid modifying a running worker.

## Startup and integration

In source the executable is `scripts/local-voice/run.sh`. The package layout is `<prefix>/server/local-voice/run.sh`, beside `<prefix>/server/node_modules/@turnpanel/config`. Keep the worker directory structure and executable bits. Set `voice` to its absolute directory. A read-only distribution needs a writable private copy for offline installation. Online setup resolves the built source config at `../../packages/config/dist/index.js` or imports `@turnpanel/config` under `server/local-voice`. Offline setup and inference need neither Node nor the config package.

Setup writes `.venv/ready` after loading every requested engine. Run `"$voice/run.sh" --check` as the server account. Exit zero with one stdout line, `soprano` or `soprano trelis`, reports the installed voices. Failure means unavailable. This checks the platform, marker, interpreter path and required files. It does not rehash gigabytes or execute inference. Use setup for integrity checks and the synthetic tests for inference. Probe only the known worker layout. Custom executables can have their own protocol for startup arguments.

For a source server, from the repository root run

```sh
TURNPANEL_LOCAL_VOICE_WORKER="$voice/run.sh" pnpm dev
```

The server should discover ready workers only at the trusted source and package paths above. For a private copy or an explicit override, set `local_voice_worker` in TOML or `TURNPANEL_LOCAL_VOICE_WORKER` in the server environment to the absolute executable path before startup. To disable local voice, set `TURNPANEL_LOCAL_VOICE_WORKER=off`. Removing the override restores discovery. Start the installed server with its normal launcher. It owns the child process.

With organization voice enabled on localhost or HTTPS, press **Talk to Director**. That gesture starts the session directly. Read the first-use disclosure and grant microphone permission if the browser asks. There is no per-session app confirmation. Choose the voice in Director settings or the live pill. Press **End** to release the microphone.

The default worker voice is Soprano. Offer Trelis only when the check lists it. The server can pass the voice as the first argument and as `model` on each synthesis request. A stale Trelis preference on a Soprano-only installation uses Soprano for both warmup and synthesis. A missing marker fails `--check`. Rerun setup before relying on an older installation, including one with an explicit path.

## Troubleshooting

- **Unavailable**. Run the check as the server account. Check the absolute path, execute and directory traversal permissions, the Python symlink and organization voice settings. A deployed script alone is insufficient.
- **No matching wheel**. Check `uname -sm`, `getconf GNU_LIBC_VERSION` on Linux, `sw_vers -productVersion` on Mac and Python 3.12. Rebuild the wheelhouse on a matching host. Use native arm64 on Mac.
- **Missing config module**. Build the source config package or check the packaged production dependency. Use offline setup for a standalone copy.
- **Missing or corrupt weights**. Restore the named file from a matching verified bundle or repeat connected preparation. Keep the ONNX decoder and its adjacent `.data` together. Never disable checksum checks.
- **MLX or OpenBLAS error**. Check backend and library availability under the server account. Use an isolated Soprano-only install if acceleration is unavailable.
- **No speech**. Run the synthetic tests first. Then check browser microphone permission, secure origin and the selected voice. See [diagnostics](../../scripts/local-voice/README.md#silent-director-diagnostics) for timing and signal statistics.
