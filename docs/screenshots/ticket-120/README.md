# Ticket #120 review screenshots

Captured from the actual RequestPanel and shared PermissionControl components in an isolated UI fixture, with a fictional Claude Code job. The fixture uses local state for mode changes; server behavior is covered by job-service tests. Browser checks verify that confirmation focuses Cancel and that neither viewport overflows.

| State | Desktop | 390px |
| --- | --- | --- |
| Pending command | ![Desktop panel](panel-1280.png) | ![Mobile panel](panel-390.png) |
| Harness modes | ![Desktop menu](modes-1280.png) | ![Mobile menu](modes-390.png) |
| Bypass confirmation | ![Desktop confirmation](confirm-1280.png) | ![Mobile confirmation](confirm-390.png) |
