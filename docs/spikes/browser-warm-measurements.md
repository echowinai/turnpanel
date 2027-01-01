# Browser warm-view measurements (#146)

Historical benchmark for the retired Browser tab. Use commit `c2e510ff` to reproduce it.

Measured 2026-11-08 on Linux arm64, Node 24.22.1, Chromium 156, loopback. The benchmark uses a real HostChromiumBackend with an animated fictional page, CDP JPEG capture, the production browser service, the real StreamClient over WebSocket, the production React hook and real canvas decoding. It creates temporary profiles and removes them on exit. No accounts or outside endpoints are involved.

```
pnpm typecheck
node scripts/browser-warm-benchmark.mjs --baseline-ref 5c5a196f
node scripts/browser-warm-benchmark.mjs
```

Set `CHROMIUM_PATH` to the Chromium executable on a different platform. The baseline loads the original client hook from that commit through a Vite virtual module. The server is the current service in both runs; baseline clients never send pause, so they retain the original three-second disconnect linger. Each viewport runs 12 switches, hiding for 100 ms between switches. The first picture is measured by animation-frame polling until the canvas has nontransparent pixels and the hook reports a picture. Live time additionally waits for the hook's connection to be open after remount. Values include scheduling to the next animation frame.

| Viewport | First picture median / p95, before | First picture median / p95, after | Live picture median / p95, before | Live picture median / p95, after |
|---|---|---|---|---|
| Desktop 1280×800 | 28.5 / 41.0 ms | 2.9 / 3.7 ms | 28.5 / 41.0 ms | 28.8 / 39.8 ms |
| Phone 390×844 | 28.1 / 45.0 ms | 3.4 / 4.3 ms | 28.2 / 45.0 ms | 26.9 / 37.4 ms |

The retained picture appears before the first paint on return; the measured delay is the polling interval. Live JPEG capture is already fast on loopback, so the improvement here is removing the blank interval and retaining the decoder and channel. These numbers do not establish latency on remote networks or VM H.264 hardware.

Hidden measurements sample five seconds after a 100 ms settling period, excluding a frame already in flight when navigation started. CPU is average percent of one core. Relay CPU uses Node `process.cpuUsage`; client CPU uses Chromium's `Performance.TaskDuration` delta. Neither includes remote Chromium page animation or VM encoder CPU. The before case can still capture for the three-second linger, whereas pause stops unneeded capture immediately.

| Viewport | Video bytes / frames while hidden, before → after | Node relay CPU, before → after | Client renderer task time, before → after |
|---|---|---|---|
| Desktop | 0 / 0 → 0 / 0 | 0.807% → 0.143% | 0.0103% → 0.0080% |
| Phone | 0 / 0 → 0 / 0 | 0.609% → 0.082% | 0.0114% → 0.0102% |

There is no claimed bandwidth improvement over unsubscribing: both send no video while hidden. The warm case achieves that while retaining the channel and decoder. State/control messages and the shared socket's other subscriptions are outside the video byte count. CPU numbers are small and subject to machine load.

The benchmark asserts live p95 below 300 ms and zero steady-state hidden video frames. Tests also exercise H.264 with a stand-in encoder and decoder, verifying that the last paused viewer stops the encoder, that another active viewer continues normally, and that resume supplies a keyframe. The cache tests cover pause/resume, sharing, least-recently-used eviction, timeout and last-frame reconnect, whole-window visibility, memory pressure, data saver, low battery, late JPEG completion and identity isolation. They use fake time for five-minute expiry. Browser engine and VM tests retain their existing platform gates.

Defaults and unsupported platform signals are documented in browser.md, with the protocol in api.md. No VM image contents change.
