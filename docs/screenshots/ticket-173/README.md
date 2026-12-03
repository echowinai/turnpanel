# Ticket #173: agent system status rows

The screenshots use the real system-note component and transcript grouping with fictional, deterministic
GitHub, account, helper, usage and permission events. They cover light and dark at desktop and phone sizes.
The browser check verifies one grouped GitHub row, collapsed instructions, no person label, no horizontal
overflow, expandable details and no browser errors. Helper delivery, legacy messages and automation resumes
are exercised separately by behavioral tests.

- [Desktop, light](desktop-light.png)
- [Desktop, dark](desktop-dark.png)
- [Phone, light](phone-light.png)
- [Phone, dark](phone-dark.png)

To reproduce, start Vite in `apps/ui` and run from the repository root:

```sh
node apps/ui/e2e/system-notes.spec.ts --base http://127.0.0.1:7413 --shots docs/screenshots/ticket-173 --chromium /usr/bin/chromium
```
