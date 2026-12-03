# Ticket #148: browser readiness and recovery

The browser used to start on first use and expire after ten minutes. It now warms
from space readiness, after the proxy and its CA are ready. Host spaces warm at
server startup and within one second of creation. Crashes are audited and retried
with capped exponential backoff, including repeated short-lived processes.

Both launch paths disable browser prompts while preserving the profile. Select
and date editors use renderer overlays; file choosers and JavaScript dialogs use
controller-only UI and the existing agent operations. Browser tools report process
health. Idle excess tabs are trimmed, and idle JavaScript heap growth can recycle
the process when no person or tool is acting.

The first-picture path had no deadline, screencast errors were ignored, and host
JPEG keyframe requests did nothing. Capture generations now invalidate old pictures,
JPEG keyframes restart capture, a bounded still can prime a lost screencast, and the
viewer reattaches once after four seconds, then offers Retry and Restart browser.
Failures record their cause. Static JPEG pages need not keep repainting.

## Measurements

Real Chromium on Linux ARM64, a loopback fictional page, default 250 ms settle
policy. Each run opened alternating owners' tabs 100 times. Numbers include the
page read; they are not just Target.createTarget latency.

| Measurement | Base revision 206442ee | Updated browser |
| --- | ---: | ---: |
| First on-demand open | 536 ms | Process warmed before the call |
| Process startup outside the job call | On demand | 149 ms |
| Warm open median | 430 ms | 427 ms |
| Warm open p95 | 443 ms | 433 ms |
| Open failures over 100 cycles | 0 | 0 |

The updated scripted run also checked that frames arrived, prompt preferences were
disabled, rendered select/date pickers were accessible, a controller could answer
a JavaScript dialog, idle expiry did not stop a warm process, and an externally
stopped browser restarted automatically. Deterministic client tests cover a missing
first picture, one automatic reattachment, an actionable error, manual retry,
static JPEG pages, and the existing hidden-view pause and mobile input behavior.
Review regressions also exercise a real React controlled date field and a manual
restart that fails once, then recovers automatically through backoff.

## Validation and limits

TypeScript project checks, production build and all guest-agent Go tests passed.
Focused browser UI and resilience checks passed 79 tests; the API, backend, live
UI and composition regression subset passed 71 tests.

A full repository run was also attempted with the space's default musl Node. The
packaged sqlite-vec binary needs glibc, causing unrelated database failures. Using
Node 24.22.1 with the matching glibc Rolldown binding made those database tests pass.
The compatible broad run passed 4,999 tests, with 23 failures across four suites
and four child-process EPIPE errors. It still exposed existing app-renderer, process-cleanup,
UI timing and browser viewport-stream failures. The viewport failure reproduces on
the untouched base and can cascade into later takeover tests because their fixture
does not release control after the first failed assertion. No tests were removed,
skipped or weakened. Repository lint still reports the pre-existing direct
environment read in llama-engine.real.test.ts; touched files pass Biome and the
repository rules introduce no new findings.

Computer Chromium and container guest lifecycle code were exercised here. A full
VM display pipeline and physical macOS, Windows and mobile-device runs were not
available in this environment. These remain deployment checks, not claimed results.
A base image release is required for the guest launch flags and profile preferences.
