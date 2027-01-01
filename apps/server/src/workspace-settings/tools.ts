import { ApiError, settingsTools } from "@turnpanel/api";
import type { Mail } from "../notifications/mail.js";
import type { TunnelManager } from "../reaching/tunnel.js";
import type { ToolRegistry } from "../registry/registry.js";
import { sendTestEmail } from "./email-test.js";
import type { WorkspaceSettingsService } from "./service.js";
import { previewTelemetry, type TelemetryFacts } from "./telemetry-preview.js";

export interface SettingsToolsDeps {
  settings: WorkspaceSettingsService;
  smtp():
    | {
        host: string;
        port: number;
        security: "tls" | "starttls";
        username?: string | undefined;
        password?: string | undefined;
        from: string;
      }
    | undefined;
  /** With `mail_transport = turnpanel`, the test email goes through TurnPanel's mail bridge instead. */
  mail?: Pick<Mail, "transport" | "unavailable" | "sendTest">;
  telemetryFacts(): TelemetryFacts;
  telemetryEnvelope(): settingsTools.TelemetryEnvelope;
  tunnel: TunnelManager;
  hostedAccess: {
    get(): "all" | string[];
    set(allowed: "all" | string[], by: string): void;
  };
}

/** settings.get, settings.set, settings.airGap, settings.testEmail and settings.telemetryPreview. Workspace admins; the broker decides. */
export function registerSettingsTools(registry: ToolRegistry, deps: SettingsToolsDeps): void {
  registry.implement(settingsTools.settingsGet, () => deps.settings.get());
  registry.implement(settingsTools.settingsSet, (input, ctx) => deps.settings.set(input, ctx.principal));
  registry.implement(settingsTools.settingsSetLogo, (input, ctx) => ({
    logoUrl: deps.settings.setLogo(input.image, ctx.principal),
  }));
  registry.implement(settingsTools.settingsAirGap, (input, ctx) =>
    deps.settings.setAirGap(input.enabled, input.confirm, ctx.principal),
  );
  registry.implement(settingsTools.settingsTestEmail, async (input) => {
    if (deps.mail?.transport() === "turnpanel") {
      const off = deps.mail.unavailable();
      if (off) throw new ApiError("unavailable", off);
      return deps.mail.sendTest(input.to);
    }
    const smtp = deps.smtp();
    if (!smtp)
      throw new ApiError(
        "invalid_input",
        "Email isn't set up yet. Save the SMTP host and the From address first.",
      );
    return sendTestEmail(smtp, input.to);
  });
  registry.implement(settingsTools.settingsTelemetryPreview, () => ({
    ...previewTelemetry(deps.telemetryFacts()),
    envelope: deps.telemetryEnvelope(),
  }));
  registry.implement(settingsTools.tunnelStatus, async () => {
    await deps.tunnel.poll();
    return deps.tunnel.status();
  });
  registry.implement(settingsTools.tunnelEnable, (_input, ctx) =>
    deps.tunnel.enable(ctx.principal.personId ?? "unknown"),
  );
  registry.implement(settingsTools.tunnelDisable, () => deps.tunnel.disable());
  // The tool calls are the audit record of who claimed, renamed or released which name (auditInput: name).
  registry.implement(settingsTools.tunnelCheckName, (input, ctx) =>
    deps.tunnel.checkName(input.name, ctx.principal.personId ?? "unknown"),
  );
  registry.implement(settingsTools.tunnelClaim, (input, ctx) =>
    deps.tunnel.claim(input.name, ctx.principal.personId ?? "unknown"),
  );
  registry.implement(settingsTools.tunnelRename, (input, ctx) =>
    deps.tunnel.rename(input.name, ctx.principal.personId ?? "unknown"),
  );
  registry.implement(settingsTools.tunnelRelease, (_input, ctx) =>
    deps.tunnel.release(ctx.principal.personId ?? "unknown"),
  );
  registry.implement(settingsTools.tunnelDomainsList, () => deps.tunnel.domains());
  registry.implement(settingsTools.tunnelDomainsAdd, (input) => deps.tunnel.addDomain(input.hostname));
  registry.implement(settingsTools.tunnelDomainsRemove, (input) => deps.tunnel.removeDomain(input.hostname));
  registry.implement(settingsTools.hostedAccessGet, () => ({ allowedSpaces: deps.hostedAccess.get() }));
  registry.implement(settingsTools.hostedAccessSet, (input, ctx) => {
    const old = deps.hostedAccess.get();
    deps.hostedAccess.set(input.allowedSpaces, ctx.principal.personId ?? "unknown");
    ctx.audit({
      action: "workspace.setting_changed",
      outcome: "success",
      target: { type: "setting", name: "hosted_models.allowed_spaces" },
      details: { key: "hosted_models.allowed_spaces", old, new: input.allowedSpaces, source: "ui" },
    });
    return { allowedSpaces: deps.hostedAccess.get() };
  });
}
