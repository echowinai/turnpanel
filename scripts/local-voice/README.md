# Local voice for Director

Use a trusted checkout on the TurnPanel server. The worker runs as the server user. Keep its executable, Python environment and model directory outside any space writable by untrusted users. Tested on x86-64 Linux with CPU inference. Apple Silicon Macs require macOS 14 or later and use a separate PyTorch build. The Mac dependency set has been checked, but playback speed on Mac is unverified. Allow about 3 GB for model downloads and additional space for Python, PyTorch and a 1.2 GB cache.

From the repository root, with the normal TurnPanel development prerequisites, curl and uv installed, run

```sh
./scripts/local-voice/setup.sh
TURNPANEL_LOCAL_VOICE_WORKER="$PWD/scripts/local-voice/run.sh" pnpm dev
```

Setup downloads Python packages, verifies pinned model files against SHA-256 and builds the int8 cache. Runtime uses private pipes without a network listener or model downloads. To disable local speech, unset the variable and restart the server. One worker serves one request at a time and releases the models after five idle minutes. A cold start takes longer. Stop during inference discards the worker.

This starts a separate development instance with data in `.dev/`. Open Director on localhost or HTTPS. With organization voice enabled, choose **Local voice** (speaker icon on narrow screens). **Record** and **Finish recording** produce an editable English draft. You can also upload a clip up to 35 seconds or type a sentence and choose **Read back**. **Send to Director** submits the reviewed draft to the current conversation. A short reply plays automatically. Use **Stop** to silence it. Longer replies and approvals remain in chat.

Audio travels to the TurnPanel server, which may be a different machine from your browser. Local speech makes no external calls. The submitted message and Director's actions still follow the configured harness, permissions and retention settings.

The worker uses [Cohere Transcribe 2 Nano](https://huggingface.co/CohereLabs/cohere-transcribe-2.0-nano) via [gn64's int8 ONNX conversion](https://huggingface.co/gn64/cohere-transcribe-2-nano-onnx-int8) and [Cloudy's Caramel-2](https://huggingface.co/naklecha/caramel-2). The PyTorch adaptation changes inference, quantization and audio filtering. See [NOTICE](NOTICE) and [the Apache license](LICENSE.caramel). Weights are installed separately.
