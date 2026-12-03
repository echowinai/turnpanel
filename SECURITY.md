# Security

## Reporting a vulnerability

Use **Security → Report a vulnerability** on GitHub when private vulnerability reporting is available. You can also email [privacy@turnpanel.com](mailto:privacy@turnpanel.com) with the subject `TurnPanel security report`.

Include the affected version and platform, how to reproduce the issue, and its impact. Keep reports out of public issues and pull requests, and remove credentials and personal data from attachments. We'll acknowledge your report, keep you updated, and offer credit when the fix ships.

## Scope

In scope: the TurnPanel server, the web UI, the desktop shell, the guest agent and base image, the space runtime, and the API and tool registry. The trust boundaries they are meant to enforce are described in `docs/specs/architecture.md`, section 4.

The Super Space runs directly on the host by design and is available only to admins; behaviour that follows from that design is not a vulnerability.
