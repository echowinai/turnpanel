# Local voice for Director

See the [setup and startup contract](../../docs/specs/local-voice-setup.md) for platform requirements, offline installation, packaged paths, upgrades and troubleshooting. Install in a trusted directory on the server. Use a separate preparation machine if the deployment is air-gapped.

For a connected source checkout with the workspace dependencies installed, run these commands from the repository root. A clean install uses Soprano, Silero VAD and Cohere Nano. Add `--trelis` to setup for both voices.

```sh
pnpm --filter @turnpanel/config build
./scripts/local-voice/setup.sh --download
./scripts/local-voice/run.sh --check
TURNPANEL_LOCAL_VOICE_WORKER="$PWD/scripts/local-voice/run.sh" pnpm dev
```

With organization voice enabled, open TurnPanel on localhost or HTTPS and choose **Talk to Director**. That gesture starts voice directly. Read the first-use disclosure and allow microphone access if the browser asks. Choose **Soprano** or, when installed, **Trelis**. A saved Trelis choice on a Soprano-only worker uses Soprano. Change engines in the live pill or Director settings. Your choice persists and applies to the next message or alert without a refresh or restart. Try “How is the build going?” to hear a short acknowledgement before a job check. Quick answers skip it. A pause of about 800 ms sends your words to Director without review. Keep working on other pages while listening. **Mute** stops microphone input. **Alerts** controls unsolicited spoken cues independently. **Review** opens the relevant screen. **Interrupt** cuts speech short. **End** releases the microphone. Approvals and questions stay on screen.

The server can discover a ready worker at the trusted source or packaged path. Set `TURNPANEL_LOCAL_VOICE_WORKER=off` to disable local voice. Removing a path override allows discovery again. Rerun setup for older installations without `.venv/ready`.

Audio goes to the TurnPanel server, which can be a different computer from the browser. Local inference uses private pipes without network calls or audio storage. Submitted words go to Director chat and the configured harness. The worker loads at session start and exits five minutes after the last session closes.

## Engines and performance

Both platforms run [Cohere Transcribe 2 Nano int8](https://huggingface.co/gn64/cohere-transcribe-2-nano-onnx-int8) on CPU. The server finds candidate utterances. The worker checks each with Silero VAD before recognition. Setup extracts only the pinned ONNX graph and verifies its checksum. With voice diagnostics enabled, `speech.check` records the detector version and decision without content. ONNX Runtime uses at most four threads per session and disables idle spinning.

[Trelis Streaming Text-to-Speech 1 EN](https://huggingface.co/Trelis/streaming-text-to-speech-1-en) uses the built-in Aoife voice. Setup converts the pinned checkpoint and [Qwen audio decoder](https://huggingface.co/Qwen/Qwen3-TTS-Tokenizer-12Hz) into MLX weights with an 8-bit talker, 4-bit code predictor and 8-bit heads. The activation math stays in float32 to avoid overflow. See [NOTICE](NOTICE) for attribution.

[Soprano 80M](https://huggingface.co/KevinAHM/soprano-onnx) runs on ONNX Runtime on Mac and Linux. Completed sentences stream in 24 kHz frames while their tokens are still being generated. A short final phrase can share its preceding sentence’s prompt when both are already available, reducing loops without waiting for more text. A line left open with `more` is spoken a sentence or long clause at a time as its words arrive, and cancel works while it waits. Soprano needs a whole prompt, so it cannot start in the middle of a sentence the way Trelis does, and each piece sets its own intonation. The worker warms the selected model on startup and caches the other after first use. The first switch may take longer.

For Trelis, Director feeds plain words into a single decoder as it writes. Formatted text waits for cleanup. The worker emits 80 ms frames at 24 kHz. Interrupt cancels between frames, including when the decoder is waiting for more text. A pause of 1.2 seconds in Director's output closes the current line so other sessions can use the worker.

For Trelis, Apple Silicon uses Metal. Linux CPU expands the packed projections once and uses OpenBLAS for inference. On a slow CPU the server requests buffering so a line plays without gaps. This can add several seconds. Linux setup also accepts `./scripts/local-voice/setup.sh --download cuda12` or `cuda13` to select the corresponding MLX GPU wheel on compatible NVIDIA systems. These GPU options have not been tested here.

## Verification

After setup, run these checks from the repository root.

```sh
cd scripts/local-voice
./run.sh --check
.venv/bin/python -B -m unittest test_setup test_speech_detector test_soprano
.venv/bin/python -B benchmark_soprano.py
# Only when --check also lists trelis
.venv/bin/python -B -m unittest test_trelis
.venv/bin/python -B benchmark.py
```

Run `pnpm vitest run scripts/local-voice` from the repository root to check repeated idle noise, quiet answers, playback and interruptions with synthetic audio in memory.

With both voices installed and the server built, run `node scripts/local-voice/smoke.mjs` from the repository root on a real-time device. It sends synthetic speech through the compiled detector and recognizer, checks that changing pages preserves the original job reference, and verifies audio arrives before the final text. It uses a simulated Director without opening a microphone or sending a real message.

The Trelis benchmark supplies five completed English lines, bypassing playback buffering. Throughput is seconds of audio per second of processing. The first-frame measurement excludes endpoint detection, Director response time and browser playback.

| Environment | Cold start through first line | Warm first frame, median | Synthesis | Transcription |
| --- | ---: | ---: | ---: | ---: |
| M4 Mac | 10.09 s | 42 ms | 2.37× | 37.16× |
| Ubuntu 24.04 ARM64 VM, four CPUs | 11.43 s | 399 ms | 0.26× | 19.56× |

Incremental input on the warm Mac took roughly 300 ms to first audio. The Linux VM needed 7.35 seconds to buffer “The build passed.” On both platforms the recognizer added “But” to one of five synthetic lines. These tests do not measure live room acoustics or Linux x86-64 throughput.

The Soprano benchmark speaks a 182-character, three-sentence reply in-process, once as its words arrive and once after the whole reply is known, taking the median of three rounds. First audio is measured from the first word. Other benchmarks were running on the M4 Mac at the time (load average about 5), so treat the figures as a loaded machine.

| Words arriving | Reply complete | First audio, whole | First audio, streamed | Synthesis, whole | Synthesis, streamed |
| --- | ---: | ---: | ---: | ---: | ---: |
| All at once | 0 s | 1.96 s | 0.10 s | 4.41× | 3.86× |
| 30 a second | 1.07 s | 2.67 s | 0.39 s | 5.42× | 4.68× |
| 10 a second | 3.20 s | 4.43 s | 0.92 s | 7.02× | 4.92× |

Streamed playback had no gaps in any round. Decoding in overlapping windows costs roughly a tenth to a third of throughput. Soprano has not been timed on Linux since streaming was added.

### Silent Director diagnostics

Start the server with `TURNPANEL_VOICE_DEBUG=on` and reload the client. The only diagnostic file is `voice-debug.jsonl` under the server data directory. From the repository root, run `node scripts/local-voice/timeline.mjs` for development or pass the file path followed by an optional turn id. The server logs identifiers, lengths, signal statistics, timing and worker resource use. It never logs speech content or PCM. Disable the switch and remove the file after testing.

After setup, run `.venv/bin/python -B soak_soprano.py` here for a six-minute silent comparison of fresh, idle and repeatedly used workers. It prints JSON lines to stdout without using a sound device. The first sample includes startup. RSS is in KiB and CPU time is cumulative. Compare digests for identical inputs. A recognizer match checks words only.
