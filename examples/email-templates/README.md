# Email templates preview

An example TurnPanel app that previews invitations, sign-in and confirmation codes, the test email and
notification digests with fictional sample data, in Preview, plain text and HTML views at desktop and phone
widths.

It is a standalone app folder: `manifest.json`, `main.jsx`, `style.css`, `icon.svg` and a local copy of the
server's templates in `email-templates.ts` (a space app cannot import the server's module, so the copy mirrors
`apps/server/src/notifications/email-templates.ts`; keep the two in sync when the server's templates change).

## Try it in a space

Use a job in a space where you have Manage access so the job can test and install the app.
With this repository checked out and your shell at its root, copy the example into a new
app folder and run the preview checks:

```sh
mkdir /space/apps/email-templates &&
  cp examples/email-templates/* /space/apps/email-templates/ &&
  turnpanel call apps.test --json '{"appId":"email-templates"}'
```

Review the check results and any screenshots it returns. If the checks pass, install
the app and open **Email templates** from the space's app list:

```sh
turnpanel call apps.install --json '{"appId":"email-templates"}'
```

The app requests no capabilities, stores nothing and makes no network requests.
