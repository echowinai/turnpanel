# Moving a job to another space

The sidebar, Recent and header menus open one searchable confirmation. Job trees retain their ids, full events,
pins, blobs and attachments. The next turn starts a fresh harness session with transcript replay and a move note.
Optional workspace folders copy without overwriting the target; app and attachment copies share a confined file
transfer primitive. Apps and automation jobs are refused rather than silently detaching their source bindings.

Moves between different home nodes are refused before any change, matching the existing app transfer boundary.
Move the spaces onto the same node first. Secrets, integrations, GitHub connections, browser state, port forwards
and app links stay behind; the dialog explains the target's settings apply.

## Visual evidence

The fixture uses the real menu and dialog with fictional data. Run Vite in apps/ui, then
`node apps/ui/e2e/job-move.spec.ts --base http://localhost:5180 --shots docs/screenshots/ticket-180`.

![Desktop menu](../../screenshots/ticket-180/1280-menu.png)
![Desktop dialog](../../screenshots/ticket-180/1280-dialog.png)
![Phone menu](../../screenshots/ticket-180/390-menu.png)
![Phone dialog](../../screenshots/ticket-180/390-dialog.png)

## Verification

Server behavioral tests cover events, recursive helpers, pins, uploads, blobs, transcript replay with the move note,
optional folders, permission refusals, running trees and rollback. UI tests cover target filtering, search, explicit
stopping and error recovery. Existing app-transfer tests verify the shared file-copy change.

The VM's system Node uses musl while sqlite-vec ships a glibc extension. Checks use Node 24.22.1 under glibc,
with a local loader-discovery adjustment to identify that process's libc rather than the host's musl ldd.
No tracked dependency, lockfile or test configuration changes are needed.

A full run passed 5,895 tests and failed 11: ten reproduce on fresh origin/main (server setup/sign-in,
harness remove/reinstall and a process cleanup timeout); the additional Chromium render failure passed in
an isolated baseline rerun. Focused tests and type checking pass. Final results are recorded in the PR.

Independent review identified a fork boundary defect, which was corrected by reusing the existing job-service
helper tree. Regression tests cover a fork moving independently of an app job and a parent moving while another
person's fork runs. The correction also validates folder choices before ending processes, allows a stopped
source runtime, applies the shared-files permission policy to uploads, and checks rollback-journal activation.
