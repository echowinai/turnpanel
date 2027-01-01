import { existsSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { defaultBinary, installPrefix, repoPath } from "./binaries.js";
export interface SettingDefinition<T extends z.ZodType = z.ZodType> {
  /** The key in the config file and the database, e.g. "listen". */
  key: string;
  description: string;
  schema: T;
  /** A function so per-OS defaults are decided when the config loads. */
  default: (ctx: DefaultsContext) => z.infer<T> | undefined;
  /** Whether a deployment may set it through TURNPANEL_<NAME> or the config file. */
  fromEnvironment: boolean;
  /** Secret values come only from a `<NAME>_FILE` variable pointing at a file. */
  secret?: boolean;
}
export interface DefaultsContext {
  platform: NodeJS.Platform;
  inDocker: boolean;
  home: string;
}
const commaList = z.union([z.array(z.string()), z.string()]).transform((v) =>
  Array.isArray(v)
    ? v
    : v
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
);
const onOff = z
  .union([z.boolean(), z.enum(["on", "off", "true", "false", "1", "0"])])
  .transform((v) => v === true || v === "on" || v === "true" || v === "1");

/** The ways in `sign_in_methods` can name (identity.md section 3). */
export const SIGN_IN_METHODS = ["password", "code", "passkey", "turnpanel"] as const;
export type SignInMethod = (typeof SIGN_IN_METHODS)[number];
function define<T extends z.ZodType>(def: SettingDefinition<T>): SettingDefinition<T> {
  return def;
}

/** Every workspace setting a deployment can set (config-and-air-gap.md §1). */
export const SETTINGS = {
  githubBinary: define({
    key: "github_binary",
    description:
      "GitHub CLI executable for Computer jobs and legacy credential refresh. Browser sign-in is native.",
    schema: z.string().min(1),
    default: ({ platform }) => defaultBinary({ packaged: platform === "win32" ? "gh.exe" : "gh", dev: "gh" }),
    fromEnvironment: true,
  }),
  githubHost: define({
    key: "github_host",
    description: "GitHub host, or the GitHub Enterprise Server host (without a scheme or path).",
    schema: z.string().regex(/^[a-zA-Z0-9](?:[a-zA-Z0-9.-]*[a-zA-Z0-9])?$/),
    default: () => "github.com",
    fromEnvironment: true,
  }),
  dataDir: define({
    key: "data_dir",
    description: "The folder holding TurnPanel's databases, spaces, images and models.",
    schema: z.string(),
    default: ({ platform, inDocker, home }) =>
      inDocker
        ? "/data"
        : platform === "linux" && home === "/var/lib/turnpanel"
          ? "/var/lib/turnpanel"
          : `${home}/.turnpanel`,
    fromEnvironment: true,
  }),
  secretKeyFile: define({
    key: "secret_key_file",
    description:
      "A file holding the node's secret key. Without it, the OS keychain or $CREDENTIALS_DIRECTORY is used.",
    schema: z.string(),
    default: () => undefined,
    fromEnvironment: true,
  }),
  variant: define({
    key: "variant",
    description:
      "Personal is one person on their computer; server supports organizations and normal sign-in.",
    schema: z.enum(["personal", "server"]),
    default: () => "server" as const,
    fromEnvironment: true,
  }),
  voiceDebug: define({
    key: "voice_debug",
    description: "Record local Director voice timing and audio diagnostics under the data directory.",
    schema: z.enum(["off", "on"]),
    default: () => "off" as const,
    fromEnvironment: true,
  }),
  localVoiceWorker: define({
    key: "local_voice_worker",
    description: "Trusted absolute speech worker path, or off to disable local Director speech.",
    schema: z.string().min(1),
    default: ({ platform }) => {
      if (platform !== "darwin" && platform !== "linux") return undefined;
      const prefix = installPrefix();
      return prefix ? join(prefix, "server/local-voice/run.sh") : repoPath("scripts/local-voice/run.sh");
    },
    fromEnvironment: true,
  }),
  memoryEmbeddingFile: define({
    key: "memory_embedding_file",
    description:
      "Optional absolute path to a 384-dimensional GGUF embedding model. Bundled llama.cpp is reserved for memory search.",
    schema: z.string().min(1),
    default: () => undefined,
    fromEnvironment: true,
  }),
  publicUrl: define({
    key: "public_url",
    description:
      "The address people use to reach the organization from outside, e.g. https://turnpanel.example.org.",
    schema: z.url(),
    default: () => undefined,
    fromEnvironment: true,
  }),
  listen: define({
    key: "listen",
    description: "Address and port of the direct listener.",
    schema: z.string().regex(/^[^\s]+:\d{1,5}$/),
    default: ({ platform, inDocker }) =>
      inDocker || platform === "linux" ? "0.0.0.0:7337" : "127.0.0.1:7337",
    fromEnvironment: true,
  }),
  directListener: define({
    key: "direct_listener",
    description:
      "Run the direct listener on listen (reaching.md section 1). Off, the server listens only on the proxy listener and the admin socket, for a machine whose only way in is a reverse proxy or the tunnel.",
    schema: onOff,
    default: () => true,
    fromEnvironment: true,
  }),
  containerNode: define({
    key: "container_node",
    description:
      "Paired Linux node for new container spaces. Keep Computer and Director local. No VM fallback when the node is offline.",
    schema: z.string().regex(/^node_[a-z0-9]{26}$/),
    default: () => undefined,
    fromEnvironment: true,
  }),
  clusterListen: define({
    key: "cluster_listen",
    description:
      "Address and port where other nodes of the cluster connect (mutual TLS). A desktop listens on loopback only until it is asked to invite a node; Linux and Docker listen on every interface.",
    schema: z.string().regex(/^[^\s]+:\d{1,5}$/),
    // 7338 is the proxy listener's loopback port on Windows, so desktops there use the next one.
    default: ({ platform, inDocker }) =>
      inDocker || platform === "linux"
        ? "0.0.0.0:7338"
        : platform === "win32"
          ? "127.0.0.1:7339"
          : "127.0.0.1:7338",
    fromEnvironment: true,
  }),
  proxySocket: define({
    key: "proxy_socket",
    description:
      "The proxy listener for reverse proxies and the tunnel: a Unix socket path, or a loopback port on Windows.",
    schema: z.string(),
    default: ({ platform }) => (platform === "win32" ? "127.0.0.1:7338" : undefined),
    fromEnvironment: true,
  }),
  proxySocketMode: define({
    key: "proxy_socket_mode",
    description:
      "Octal permissions for the proxy listener's Unix socket, such as 660 so a front web server in the service's group can reach it. Left as created when unset.",
    schema: z.string().regex(/^0?[0-7]{3}$/),
    default: () => undefined,
    fromEnvironment: true,
  }),
  caddyAdmin: define({
    key: "caddy_admin",
    description:
      "The admin socket of a Caddy web server in front of TurnPanel. When set, HTTPS on your own domain is served by Caddy on ports 80 and 443, which gets the certificate, and port 7337 stays plain HTTP.",
    schema: z.string(),
    default: () => undefined,
    fromEnvironment: true,
  }),
  trustedProxies: define({
    key: "trusted_proxies",
    description: "Comma-separated addresses allowed to send forwarded headers to the direct listener.",
    schema: z.union([z.array(z.string()), z.string()]).transform((v) =>
      Array.isArray(v)
        ? v
        : v
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean),
    ),
    default: () => [],
    fromEnvironment: true,
  }),
  httpsMode: define({
    key: "https_mode",
    description: "How the direct listener gets HTTPS: off, acme, tailscale or files.",
    schema: z.enum(["off", "acme", "tailscale", "files"]),
    default: () => "off" as const,
    fromEnvironment: true,
  }),
  httpsAcmeEmail: define({
    key: "https_acme_email",
    description: "Contact email for Let's Encrypt.",
    schema: z.email(),
    default: () => undefined,
    fromEnvironment: true,
  }),
  httpsCertFile: define({
    key: "https_cert_file",
    description: "Certificate chain (PEM) when HTTPS mode is files.",
    schema: z.string(),
    default: () => undefined,
    fromEnvironment: true,
  }),
  httpsKeyFile: define({
    key: "https_key_file",
    description: "Private key (PEM) when HTTPS mode is files.",
    schema: z.string(),
    default: () => undefined,
    fromEnvironment: true,
  }),
  httpsChallengeListen: define({
    key: "https_challenge_listen",
    description:
      "Where the plain HTTP listener for Let's Encrypt HTTP-01 challenges runs; it redirects everything else to HTTPS.",
    schema: z.string().regex(/^[^\s]+:\d{1,5}$/),
    default: () => "0.0.0.0:80",
    fromEnvironment: true,
  }),
  smtpHost: define({
    key: "smtp_host",
    description: "SMTP server.",
    schema: z.string(),
    default: () => undefined,
    fromEnvironment: true,
  }),
  smtpPort: define({
    key: "smtp_port",
    description: "SMTP port.",
    schema: z.coerce.number().int().min(1).max(65535),
    default: () => 587,
    fromEnvironment: true,
  }),
  smtpSecurity: define({
    key: "smtp_security",
    description: "tls or starttls.",
    schema: z.enum(["tls", "starttls"]),
    default: () => "starttls" as const,
    fromEnvironment: true,
  }),
  smtpUsername: define({
    key: "smtp_username",
    description: "SMTP user name.",
    schema: z.string(),
    default: () => undefined,
    fromEnvironment: true,
  }),
  smtpPassword: define({
    key: "smtp_password",
    description: "SMTP password, only through TURNPANEL_SMTP_PASSWORD_FILE.",
    schema: z.string(),
    default: () => undefined,
    fromEnvironment: true,
    secret: true,
  }),
  smtpFrom: define({
    key: "smtp_from",
    description: "The From address.",
    schema: z.string(),
    default: () => undefined,
    fromEnvironment: true,
  }),
  airGap: define({
    key: "air_gap",
    description: "Make no outside calls at all (config-and-air-gap.md §6).",
    schema: onOff,
    default: () => false,
    fromEnvironment: true,
  }),
  alwaysAllow: define({
    key: "always_allow",
    description:
      "Let jobs use a permission mode that acts without asking (Always allow, harnesses.md section 7). Off, no space may choose it.",
    schema: onOff,
    default: () => true,
    fromEnvironment: true,
  }),
  lanSharing: define({
    key: "lan_sharing",
    description:
      "Let people share a port forward on their local network from the desktop app (vm-networking.md section 5a). Off, forwards listen on each person's own computer only.",
    schema: onOff,
    default: () => true,
    fromEnvironment: true,
  }),
  signInWithTurnpanel: define({
    key: "sign_in_with_turnpanel",
    description:
      "Let people who linked a TurnPanel account sign in with it (identity.md section 3.1). It also needs a connected account and the TurnPanel add-on.",
    schema: onOff,
    default: () => true,
    fromEnvironment: true,
  }),
  emailSecondFactor: define({
    key: "email_second_factor",
    description:
      "Ask for a code sent by email after a correct password (identity.md section 3.2). It applies only while the organization can send email; passkeys and Sign in with TurnPanel never ask for it.",
    schema: onOff,
    default: () => true,
    fromEnvironment: true,
  }),
  accountDeviceTokenFile: define({
    key: "account_device_token_file",
    description:
      "A file holding the TurnPanel account's device token (config-and-air-gap.md section 4). Set, the organization is connected to that account by the deployment: Connect and Disconnect are refused, and the file is read again on each use, so replacing it takes effect without a restart.",
    schema: z.string().min(1),
    default: () => undefined,
    fromEnvironment: true,
  }),
  tunnel: define({
    key: "tunnel",
    description:
      "Turn the tunnel on (true) or off (false) from the deployment (reaching.md section 4). Unset, an admin turns it on and off in Settings.",
    schema: onOff,
    default: () => undefined,
    fromEnvironment: true,
  }),
  tunnelLicenceFile: define({
    key: "tunnel_licence_file",
    description:
      "A file holding the tunnel's licence. Set, the tunnel uses it instead of asking the TurnPanel account for one; it is read again each time the tunnel starts.",
    schema: z.string().min(1),
    default: () => undefined,
    fromEnvironment: true,
  }),
  signInMethods: define({
    key: "sign_in_methods",
    description:
      "The ways people sign in, any of password, code (an emailed code), passkey and turnpanel (Sign in with TurnPanel); all four unless set. The sign-in page offers only these and the server refuses the others. With only turnpanel, the sign-in page goes straight to TurnPanel, and owner setup on the web and password resets are off (identity.md section 3).",
    schema: commaList.pipe(
      z
        .array(z.enum(SIGN_IN_METHODS))
        .min(1, "name at least one of password, code, passkey and turnpanel")
        .transform((v) => [...new Set(v)]),
    ),
    default: () => [...SIGN_IN_METHODS],
    fromEnvironment: true,
  }),
  mailTransport: define({
    key: "mail_transport",
    description:
      "How email is sent: smtp (the organization's own mail server, the default) or turnpanel (through the TurnPanel add-on's mail bridge as the connected account, for TurnPanel Cloud; notifications.md section 3).",
    schema: z.enum(["smtp", "turnpanel"]),
    default: () => "smtp" as const,
    fromEnvironment: true,
  }),
  hostAccess: define({
    key: "host_access",
    description:
      "Let people work on the host itself: Computer (the Super Space) and local spaces, which run with no sandbox (space-runtime.md section 8). Off, nobody reaches them, nothing runs in them, and new spaces run only in a sandbox. Configuration only; TurnPanel Cloud turns it off.",
    schema: onOff,
    default: () => true,
    fromEnvironment: true,
  }),
  director: define({
    key: "director",
    description:
      "Let organization admins have a Director, a personal agent that uses TurnPanel for them (director.md). Off, every Director stops and keeps its data. It has no effect while host_access is off.",
    schema: onOff,
    default: () => true,
    fromEnvironment: true,
  }),
  telemetry: define({
    key: "telemetry",
    description:
      "Send anonymous product events. Off by default; DO_NOT_TRACK=1 and air-gapped mode always turn it off.",
    schema: onOff,
    default: () => false,
    fromEnvironment: true,
  }),
  telemetryLink: define({
    key: "telemetry_link",
    description:
      "Link telemetry to the TurnPanel account, when the account is connected and allows it. Off by default; telemetry itself must be on (config-and-air-gap.md §5).",
    schema: onOff,
    default: () => false,
    fromEnvironment: true,
  }),
  telemetryCollector: define({
    key: "telemetry_collector",
    description:
      "A collector of your own for telemetry events, a URL. Events go there directly, in the shape the TurnPanel add-on would deliver. Unset, official builds deliver through the add-on and a build from source sends nothing.",
    schema: z.url(),
    default: () => undefined,
    fromEnvironment: true,
  }),
  updateChecks: define({
    key: "update_checks",
    description: "Check the release channel for updates.",
    schema: onOff,
    default: () => true,
    fromEnvironment: true,
  }),
  marketplace: define({
    key: "marketplace",
    description:
      "The extension marketplace: on (the default one, reached through the TurnPanel add-on), off, or a custom URL.",
    schema: z.string(),
    default: () => "on",
    fromEnvironment: true,
  }),
  resourcesDir: define({
    key: "resources_dir",
    description:
      "The folder holding what the build carries beside the server, such as the bundled add-on in addon/ (addon.md §2). Found from the running server in a packaged install.",
    schema: z.string().min(1),
    default: () => installPrefix(),
    fromEnvironment: true,
  }),
  addonPath: define({
    key: "addon_path",
    description:
      "For development: a local TurnPanel add-on binary to run instead of the downloaded, signed one (addon.md §2). It is used without a signature check, and Health warns while it is set. An official build refuses it unless addon_unsigned is allow.",
    schema: z.string().min(1),
    default: () => undefined,
    fromEnvironment: true,
  }),
  addonUnsigned: define({
    key: "addon_unsigned",
    description:
      "allow lets an official build run the unsigned add-on named by addon_path; refuse (the default) keeps it to signed downloads.",
    schema: z.enum(["allow", "refuse"]),
    default: () => "refuse" as const,
    fromEnvironment: true,
  }),
  supportReports: define({
    key: "support_reports",
    description:
      "Where problem reports are sent when a person chooses to send one: a URL of your own, or off. Unset, official builds send through the TurnPanel add-on and a build from source only saves reports locally.",
    schema: z.union([z.literal("off"), z.url()]),
    default: () => undefined,
    fromEnvironment: true,
  }),
  updatePolicy: define({
    key: "update_policy",
    description:
      "What the organization does about a new release: manual (nothing), notify (tell admins) or window (apply in the maintenance window).",
    schema: z.enum(["manual", "notify", "window"]),
    default: () => "notify" as const,
    fromEnvironment: true,
  }),
  updateWindowStart: define({
    key: "update_window_start",
    description: "The local hour (0 to 23) a maintenance window starts, when the update policy is window.",
    schema: z.coerce.number().int().min(0).max(23),
    default: () => 3,
    fromEnvironment: true,
  }),
  updateWindowHours: define({
    key: "update_window_hours",
    description: "How many hours the maintenance window lasts.",
    schema: z.coerce.number().int().min(1).max(12),
    default: () => 2,
    fromEnvironment: true,
  }),
  releaseChannel: define({
    key: "release_channel",
    description: "stable, beta or nightly. Unset, the server follows the channel its own build came from.",
    schema: z.enum(["stable", "beta", "nightly"]),
    default: () => undefined,
    fromEnvironment: true,
  }),
  modules: define({
    key: "modules",
    description: "Comma-separated Enterprise modules to load (set by the Enterprise image).",
    schema: z.union([z.array(z.string()), z.string()]).transform((v) =>
      Array.isArray(v)
        ? v
        : v
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean),
    ),
    default: () => [],
    fromEnvironment: true,
  }),
  vmmBinary: define({
    key: "vmm_binary",
    description:
      "The signed turnpanel-vmm helper that runs space VMs. Defaults to the one built in a source checkout (apps/vmm/dist).",
    schema: z.string(),
    default: ({ platform }) =>
      defaultBinary({
        packaged: platform === "win32" ? "turnpanel-vmm.exe" : "turnpanel-vmm",
        dev: repoPath("apps/vmm/dist/turnpanel-vmm"),
      }),
    fromEnvironment: true,
  }),
  sandboxBinary: define({
    key: "sandbox_binary",
    description:
      "The turnpanel-sandbox helper that runs container spaces on Linux (space-runtime.md section 9). Defaults to the one built in a source checkout (apps/guest-agent/dist).",
    schema: z.string(),
    default: () =>
      defaultBinary({
        packaged: "turnpanel-sandbox",
        dev: repoPath(
          `apps/guest-agent/dist/turnpanel-sandbox-linux-${process.arch === "x64" ? "amd64" : "arm64"}`,
        ),
      }),
    fromEnvironment: true,
  }),
  gvproxyBinary: define({
    key: "gvproxy_binary",
    description: "The gvproxy program that gives each space VM its network.",
    schema: z.string(),
    default: ({ platform }) =>
      defaultBinary({
        packaged: platform === "win32" ? "gvproxy.exe" : "gvproxy",
        dev:
          platform === "darwin"
            ? "/opt/homebrew/bin/gvproxy"
            : platform === "win32"
              ? "gvproxy.exe"
              : "gvproxy",
      }),
    fromEnvironment: true,
  }),
  llamaServerBinary: define({
    key: "llama_server_binary",
    description: "The llama-server program that runs local models (models.md §2).",
    schema: z.string(),
    default: ({ platform }) =>
      defaultBinary({
        packaged: platform === "win32" ? "llama-server.exe" : "llama-server",
        dev:
          platform === "darwin"
            ? "/opt/homebrew/bin/llama-server"
            : platform === "win32"
              ? "llama-server.exe"
              : "llama-server",
      }),
    fromEnvironment: true,
  }),
  resticBinary: define({
    key: "restic_binary",
    description:
      "The restic program backups run (backups.md section 2). Defaults to the one bundled beside the server; in a source checkout, the one scripts/bundle-restic.mjs put in restic-bundle/bin, else restic on PATH.",
    schema: z.string(),
    default: ({ platform }) => {
      const exe = platform === "win32" ? "restic.exe" : "restic";
      const dev = repoPath(`restic-bundle/bin/${exe}`);
      return defaultBinary({
        packaged: exe,
        dev: existsSync(dev) ? dev : exe,
      });
    },
    fromEnvironment: true,
  }),
  backupManagedTargetFile: define({
    key: "backup_managed_target_file",
    description:
      "A JSON file naming a managed backup target, written by whoever runs this machine (backups.md section 3): shown read-only in Settings > Backups, with its plan managed too unless the file says planEditable.",
    schema: z.string().min(1),
    default: () => undefined,
    fromEnvironment: true,
  }),
  moveRepositoryFile: define({
    key: "move_repository_file",
    description:
      "A JSON file naming the repository of a move TurnPanel Cloud runs (migration.md section 4.4), written by the fleet agent: `{ moveId, repository, regionHint, credentialsFile }`.",
    schema: z.string().min(1),
    default: () => undefined,
    fromEnvironment: true,
  }),
  superSpaceBrowser: define({
    key: "super_space_browser",
    description:
      "A Chromium of your own (Chrome for Testing, Chromium, Chrome or, on Windows, Microsoft Edge) for the browser of spaces on this computer (browser.md section 1). Unset, TurnPanel downloads its own pinned Chrome for Testing on first use, or uses one found on the computer when downloads are off. It always runs with its own profile. Spaces with VMs use the one in the base image.",
    schema: z.string(),
    default: () => undefined,
    fromEnvironment: true,
  }),
  browserDownload: define({
    key: "browser_download",
    description:
      "Download TurnPanel's own pinned Chrome for Testing for the browser of spaces on this computer (browser.md section 1). Off, a Chromium already on the computer is used. Always off in air-gapped mode.",
    schema: onOff,
    default: () => true,
    fromEnvironment: true,
  }),
  guestBinary: define({
    key: "guest_binary",
    description:
      "The tp-guest program, for runtimes that run the guest agent on the host. VMs carry their own copy in the base image.",
    schema: z.string(),
    default: ({ platform }) =>
      defaultBinary({
        packaged: `tp-guest-linux-${process.arch === "arm64" ? "arm64" : "amd64"}`,
        dev: repoPath(
          `apps/guest-agent/dist/tp-guest-${platform === "win32" ? "windows" : platform}-${process.arch === "arm64" ? "arm64" : "amd64"}${platform === "win32" ? ".exe" : ""}`,
        ),
      }),
    fromEnvironment: true,
  }),
  baseImage: define({
    key: "base_image",
    description:
      "A base image file to boot every space from, instead of <data>/images/<version>.img. A .tar.gz rootfs selects containers only. The file name without .img or .tar.gz is the image version.",
    schema: z.string(),
    default: () => undefined,
    fromEnvironment: true,
  }),
  internalAllow: define({
    key: "internal_allow",
    description:
      "Comma-separated hosts spaces may reach in air-gapped mode, such as a company Git server or a package mirror.",
    schema: commaList,
    default: () => [],
    fromEnvironment: true,
  }),
  allowedAddresses: define({
    key: "allowed_addresses",
    description:
      "Comma-separated private addresses or CIDR ranges spaces may reach. Everything else private is refused (vm-networking.md §3).",
    schema: commaList,
    default: () => [],
    fromEnvironment: true,
  }),
  logLevel: define({
    key: "log_level",
    description: "debug, info, warn or error.",
    schema: z.enum(["debug", "info", "warn", "error"]),
    default: () => "info" as const,
    fromEnvironment: true,
  }),
} as const;
export type SettingName = keyof typeof SETTINGS;
export type Settings = { [K in SettingName]: z.infer<(typeof SETTINGS)[K]["schema"]> | undefined };

/** TURNPANEL_ plus the key in upper case: "listen" → "TURNPANEL_LISTEN". */
export function envName(name: SettingName): string {
  return `TURNPANEL_${SETTINGS[name].key.toUpperCase()}`;
}
