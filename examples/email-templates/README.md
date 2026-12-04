# Email templates preview

An example TurnPanel app that previews every transactional email TurnPanel sends (invitations, sign-in and
confirmation codes, the test email and notification digests) with fictional sample data, in Preview, plain
text and HTML views at desktop and phone widths.

It is a standalone app folder: `manifest.json`, `main.jsx`, `style.css`, `icon.svg` and a local copy of the
server's templates in `email-templates.ts` (a space app cannot import the server's module, so the copy mirrors
`apps/server/src/notifications/email-templates.ts`; keep the two in sync when the server's templates change).

To try it, copy this folder into a space's `/space/apps/` and install it with `apps.install`. It holds no
capabilities, stores nothing and reaches no network.