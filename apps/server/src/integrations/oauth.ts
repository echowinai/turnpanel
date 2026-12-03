import { randomBytes } from "node:crypto";
import type { OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import type {
  OAuthClientInformationMixed,
  OAuthClientMetadata,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import type { SecretStore } from "../secrets/store.js";

/** Everything OAuth needs to remember about one connection. Stored whole as one integration secret. */
interface OAuthState {
  tokens?: OAuthTokens;
  client?: OAuthClientInformationMixed;
  verifier?: string;
  registrationRedirect?: string;
  pendingRedirect?: string;
  /** The `state` of the sign-in in progress, checked when the browser comes back. */
  state?: string;
}

export interface OAuthOwner {
  scope: "space" | "person";
  userId: string | null;
}

/**
 * MCP authorization for one connection: discovery, client registration, PKCE and token refresh are the
 * SDK's (`auth()`); this class is where it keeps its state. The state is an integration secret with
 * broker-only delivery (secrets.md §1), so tokens never reach a VM, a log or an API response.
 */
export class SecretOAuthProvider implements OAuthClientProvider {
  /** Set by the SDK when it wants the person to sign in; the service hands it to them. */
  authorizationUrl: URL | undefined;

  constructor(
    private readonly store: SecretStore,
    private readonly o: {
      secretName: string;
      owner: OAuthOwner;
      by: string;
      redirect: string;
      configuredClientId?: string;
      /**
       * Where this connection's client metadata document is served (`<public url>/oauth/client/<connectionId>`),
       * for servers that take one as the client ID instead of registering a client. Only offered once
       * `useMetadataDocument` is set, so a server that can register clients keeps doing that.
       */
      metadataUrl?: string;
      clientName: string;
      /** The scopes to ask for (`settings.oauth.scope`); the server's default when absent. */
      scope?: string;
      /**
       * For connecting and calling in the background: refreshing a token is fine, but a refresh that
       * fails must not start a new sign-in, which would overwrite the one a person is in the middle of.
       */
      silent?: boolean;
    },
  ) {}

  /** Set when dynamic registration was refused: the SDK then offers the metadata document, if the server takes one. */
  useMetadataDocument = false;

  get redirectUrl(): string {
    return this.o.redirect;
  }

  /** The SDK only accepts an HTTPS address with a path, so a server reached over plain http offers none. */
  get clientMetadataUrl(): string | undefined {
    return this.useMetadataDocument ? this.metadataUrl() : undefined;
  }

  private metadataUrl(): string | undefined {
    const url = this.o.metadataUrl;
    return url?.startsWith("https://") ? url : undefined;
  }

  /** The client metadata document served at `metadataUrl`: its address is its client ID. */
  metadataDocument(): (OAuthClientMetadata & { client_id: string }) | undefined {
    const url = this.metadataUrl();
    if (!url) return undefined;
    return { ...this.clientMetadata, client_id: url, token_endpoint_auth_method: "none" };
  }

  get clientMetadata(): OAuthClientMetadata {
    const client = this.read().client;
    return {
      client_name: this.o.clientName,
      redirect_uris: [this.o.redirect],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      // A public client: PKCE protects the code, and there is no secret to leak. A client registered beforehand
      // with a secret sends it in the token request instead.
      token_endpoint_auth_method:
        client && "client_secret" in client && client.client_secret ? "client_secret_post" : "none",
      ...(this.o.scope ? { scope: this.o.scope } : {}),
    };
  }

  /**
   * A client registered with the server beforehand, for servers that don't let TurnPanel register one itself.
   * With it the SDK skips dynamic registration. A secret given before is kept when none is given now.
   */
  useClient(clientId: string, clientSecret?: string): void {
    this.update((s) => {
      const keep =
        s.client && s.client.client_id === clientId && "client_secret" in s.client
          ? s.client.client_secret
          : undefined;
      const secret = clientSecret ?? keep;
      return { ...s, client: { client_id: clientId, ...(secret ? { client_secret: secret } : {}) } };
    });
  }

  private find() {
    return this.store.list().find((s) => s.name === this.o.secretName && s.scope === this.o.owner.scope);
  }

  read(): OAuthState {
    const row = this.find();
    if (!row) return {};
    try {
      return JSON.parse(this.store.reveal(row.id)) as OAuthState;
    } catch {
      return {};
    }
  }

  private write(next: OAuthState): void {
    this.store.put({
      name: this.o.secretName,
      scope: this.o.owner.scope,
      userId: this.o.owner.userId,
      binding: { mode: "broker" },
      value: JSON.stringify(next),
      by: this.o.by,
    });
  }

  private update(fn: (s: OAuthState) => OAuthState): void {
    this.write(fn(this.read()));
  }

  hasTokens(): boolean {
    return Boolean(this.read().tokens);
  }

  state(): string {
    if (this.o.silent) return "";
    const state = randomBytes(24).toString("base64url");
    this.update((s) => ({ ...s, state, pendingRedirect: this.redirectUrl }));
    return state;
  }

  pendingState(): string | undefined {
    const { state, pendingRedirect } = this.read();
    return pendingRedirect && pendingRedirect !== this.redirectUrl ? undefined : state;
  }

  /** An interactive sign-in can register a new client for the address now in use. */
  prepareAuthorization(): void {
    const { client, registrationRedirect } = this.read();
    if (!client || client.client_id === this.o.configuredClientId) return;
    const mismatchedDocument =
      /\/oauth\/client\/[^/]+$/.test(client.client_id) && client.client_id !== this.metadataUrl();
    const registeredFor =
      "redirect_uris" in client
        ? client.redirect_uris
        : registrationRedirect
          ? [registrationRedirect]
          : undefined;
    if (mismatchedDocument || (registeredFor && !registeredFor.includes(this.redirectUrl))) this.deleteAll();
  }

  clientInformation(): OAuthClientInformationMixed | undefined {
    const client = this.read().client;
    // A metadata document from an earlier public address: its redirect no longer matches, so start over.
    if (client && /\/oauth\/client\/[^/]+$/.test(client.client_id) && client.client_id !== this.metadataUrl())
      return undefined;
    return client;
  }

  saveClientInformation(client: OAuthClientInformationMixed): void {
    this.update((s) => ({
      ...s,
      client,
      registrationRedirect: client.client_id === this.o.configuredClientId ? undefined : this.redirectUrl,
    }));
  }

  tokens(): OAuthTokens | undefined {
    return this.read().tokens;
  }

  saveTokens(tokens: OAuthTokens): void {
    // A refresh response may leave out the refresh token: keep the one we have.
    this.update((s) => ({
      ...s,
      tokens: { ...tokens, refresh_token: tokens.refresh_token ?? s.tokens?.refresh_token },
      state: undefined,
      pendingRedirect: undefined,
      verifier: undefined,
    }));
  }

  redirectToAuthorization(url: URL): void {
    this.authorizationUrl = url;
  }

  saveCodeVerifier(verifier: string): void {
    if (this.o.silent) return;
    this.update((s) => ({ ...s, verifier }));
  }

  codeVerifier(): string {
    const v = this.read().verifier;
    if (!v) throw new Error("No sign-in is in progress for this connection. Start authorization again.");
    return v;
  }

  invalidateCredentials(scope: "all" | "client" | "tokens" | "verifier" | "discovery"): void {
    if (scope === "all") {
      this.deleteAll();
      return;
    }
    this.update((s) => {
      const next = { ...s };
      if (scope === "client") next.client = undefined;
      if (scope === "tokens") next.tokens = undefined;
      if (scope === "verifier") next.verifier = undefined;
      return next;
    });
  }

  deleteAll(): void {
    const row = this.find();
    if (row) this.store.delete(row.id);
  }
}
