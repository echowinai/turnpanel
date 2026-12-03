import { type FormEvent, useState } from "react";
import { useToolMutation } from "../api/hooks";
import { Button, field } from "../design/button";
import { Callout, Labeled, Outcome, Select } from "../design/kit";
import { ManagedNote, managedBy, type Settings, useSave, WithSettings } from "./settings-common";

/** The SMTP form and the test email, for Settings > Email and the setup step. */
export function EmailGroup({ settings }: { settings: Settings }) {
  const save = useSave();
  const test = useToolMutation("settings.testEmail");
  const e = settings.email;
  const keys = ["smtp_host", "smtp_port", "smtp_security", "smtp_username", "smtp_password", "smtp_from"];
  const locked = managedBy(settings, keys).length > 0;
  const [host, setHost] = useState(e.host ?? "");
  const [port, setPort] = useState(String(e.port));
  const [security, setSecurity] = useState<"tls" | "starttls">(e.security);
  const [username, setUsername] = useState(e.username ?? "");
  const [password, setPassword] = useState("");
  const [from, setFrom] = useState(e.from ?? "");
  const [to, setTo] = useState("");

  const submit = (ev: FormEvent) => {
    ev.preventDefault();
    save.mutate({
      email: {
        host: host.trim(),
        port: Number(port) || 587,
        security,
        ...(username.trim() ? { username: username.trim() } : {}),
        ...(password ? { password } : {}),
        from: from.trim(),
      },
    });
    setPassword("");
  };

  return (
    <div className="flex flex-col gap-3">
      <ManagedNote settings={settings} keys={keys} />
      <form className="grid gap-3 sm:grid-cols-2" onSubmit={submit}>
        <Labeled label="SMTP host">
          <input
            className={field}
            value={host}
            onChange={(x) => setHost(x.target.value)}
            disabled={locked}
            required
          />
        </Labeled>
        <div className="grid grid-cols-2 gap-3">
          <Labeled label="Port">
            <input
              className={field}
              inputMode="numeric"
              value={port}
              onChange={(x) => setPort(x.target.value)}
              disabled={locked}
            />
          </Labeled>
          <Labeled label="Security">
            <Select
              label="Security"
              value={security}
              onValueChange={setSecurity}
              disabled={locked}
              options={[
                { value: "starttls", label: "STARTTLS" },
                { value: "tls", label: "TLS" },
              ]}
            />
          </Labeled>
        </div>
        <Labeled label="User name">
          <input
            className={field}
            value={username}
            onChange={(x) => setUsername(x.target.value)}
            disabled={locked}
            autoComplete="off"
          />
        </Labeled>
        <Labeled
          label="Password"
          hint={e.passwordSet ? "A password is saved. Leave this empty to keep it." : undefined}
        >
          <input
            className={field}
            type="password"
            value={password}
            onChange={(x) => setPassword(x.target.value)}
            disabled={locked}
            autoComplete="new-password"
          />
        </Labeled>
        <div className="sm:col-span-2">
          <Labeled label="From address" hint="For example TurnPanel <noreply@example.org>.">
            <input
              className={field}
              value={from}
              onChange={(x) => setFrom(x.target.value)}
              disabled={locked}
              required
            />
          </Labeled>
        </div>
        {!locked ? (
          <div className="flex gap-2 sm:col-span-2">
            <Button type="submit" variant="tonal" disabled={save.isPending || !host.trim() || !from.trim()}>
              {save.isPending ? "Saving" : "Save email settings"}
            </Button>
            {e.configured ? (
              <Button variant="ghost" disabled={save.isPending} onClick={() => save.mutate({ email: null })}>
                Turn email off
              </Button>
            ) : null}
          </div>
        ) : null}
      </form>
      <Outcome error={save.error} done={save.isSuccess ? "Saved." : undefined} />
      {e.configured ? (
        <form
          className="grid gap-3 sm:grid-cols-[1fr_auto] sm:items-end"
          onSubmit={(ev) => {
            ev.preventDefault();
            test.mutate({ to: to.trim() });
          }}
        >
          <Labeled
            label="Send a test email to"
            hint="The saved settings are used, and the server's own reply is shown."
          >
            <input
              className={field}
              type="email"
              value={to}
              onChange={(x) => setTo(x.target.value)}
              required
            />
          </Labeled>
          <Button type="submit" variant="neutral" disabled={test.isPending || !to.trim()}>
            {test.isPending ? "Sending" : "Send test email"}
          </Button>
        </form>
      ) : null}
      {test.data ? (
        <Callout
          tone={test.data.ok ? "success" : "danger"}
          role={test.data.ok ? "status" : "alert"}
          title={test.data.ok ? "The server accepted it" : "The server didn't accept it"}
        >
          <p className="font-mono text-micro">{test.data.reply}</p>
          {test.data.error ? <p>{test.data.error}</p> : null}
        </Callout>
      ) : null}
      {test.error ? <Outcome error={test.error} /> : null}
    </div>
  );
}

/** Settings > Email. */
export function EmailSection() {
  return <WithSettings label="email settings">{(s) => <EmailGroup settings={s} />}</WithSettings>;
}
