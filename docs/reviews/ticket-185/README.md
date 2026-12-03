# Ticket #185: first-run onboarding on a new cloud computer

A brand-new TurnPanel Cloud computer opens to the setup wizard instead of "No spaces yet": five steps (Welcome, First space, Agents, Invite your team, Ready) with "Step x of 5", each skippable, recorded on the server so coming back resumes at the same step. The base image isn't cached on this fixture's computer: it downloads by itself from the first page (the card under Welcome), the first space is made while it is still downloading, and the space shows "Preparing the space environment… N%" and then starts by itself. The spec is in `docs/specs/screens.md` section 3.3 and `docs/specs/base-image.md` section 5.

## Reproducible browser evidence

Start Vite in `apps/ui` (`npx vite --port 5185`), then:

```sh
node apps/ui/e2e/first-run.spec.ts --base http://127.0.0.1:5185 --shots <folder> --chromium /usr/bin/chromium
```

The fixture (`apps/ui/e2e/first-run.tsx`) runs the real wizard pages, `/` and the preparing banner over a fake server kept in localStorage, with fictional people. The script walks every step at 1280 × 800 and 390 × 844 in light and dark (twenty-eight screenshots), checks nothing scrolls sideways and no page error happens, reloads after the first space to check the wizard resumes at Agents, and waits for the space to start once the download is done. It accepts no policy and spends nothing. A selection is kept here:

- Welcome: [desktop light](desktop-light-1-welcome.png), [desktop dark](desktop-dark-1-welcome.png), [phone dark](phone-dark-1-welcome.png)
- First space: [desktop light](desktop-light-2-first-space.png), [phone dark](phone-dark-2-first-space.png)
- Agents: [before sign-in](desktop-light-3-agents.png), [connected, desktop light](desktop-light-3-agents-connected.png), [connected, desktop dark](desktop-dark-3-agents-connected.png), [phone dark](phone-dark-3-agents-connected.png)
- Invite your team: [desktop light](desktop-light-4-invite.png), [phone light](phone-light-4-invite.png), [phone dark](phone-dark-4-invite.png)
- Ready: [desktop light](desktop-light-5-done.png), [phone light](phone-light-5-done.png), [phone dark](phone-dark-5-done.png)
- The space after "Start your first job": [preparing, desktop](desktop-light-6-space-preparing.png), [preparing, phone](phone-dark-6-space-preparing.png), [started, desktop](desktop-light-7-space-started.png), [started, phone](phone-dark-7-space-started.png)

The space's emoji shows as a box in these screenshots because the headless browser has no emoji font.

The server side of "the base image is always there" is covered by `apps/server/src/spaces/first-start.test.ts` (a fresh node with no image: the space waits, the download starts at once, survives dropped connections, and the space starts by itself), `apps/server/src/machine/base-images.test.ts` (retries, network and disk failure words, readiness) and `apps/server/src/reaching/signed-download.test.ts` (resuming with `Range`).
