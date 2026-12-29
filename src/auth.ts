import { createHash, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import open from "open";
import { z } from "zod";
import type { Config } from "./config.js";
import { PublicError } from "./errors.js";

const endpoints = {
  authorize: "https://login.seznam.cz/api/v1/oauth/auth",
  token: "https://login.seznam.cz/api/v1/oauth/token",
  user: "https://login.seznam.cz/api/v1/user",
};
const tokenSchema = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1).optional(),
  expires_in: z.number().positive(),
  scopes: z.array(z.string()).optional(),
});

export interface Credentials { email: string; accessToken: string }
export interface CredentialProvider {
  getCredentials(): Promise<Credentials>;
  invalidate?(accessToken: string): void;
}
interface Session extends Credentials { refreshToken?: string; expiresAt: number }

export function createPkce() {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

export class SeznamAuth implements CredentialProvider {
  private session?: Session;
  private pending?: Promise<void>;
  private refreshing?: Promise<Credentials>;
  private server?: Server;
  private timer?: NodeJS.Timeout;
  private lastError?: string;
  private closed = false;
  private generation = 0;
  private authorizationUrl?: string;

  constructor(
    private readonly config: Pick<Config, "clientId" | "redirectUri" | "loginMode">,
    private readonly deps: {
      fetch?: typeof fetch;
      openBrowser?: (url: string) => Promise<unknown>;
      timeoutMs?: number;
    } = {},
  ) {}

  async getCredentials(): Promise<Credentials> {
    if (this.closed) throw new PublicError("Authentication service is closed.");
    if (this.session && this.session.expiresAt > Date.now() + 60_000) {
      return { email: this.session.email, accessToken: this.session.accessToken };
    }
    if (this.session?.refreshToken) {
      this.refreshing ??= this.refresh().finally(() => { this.refreshing = undefined; });
      return this.refreshing;
    }
    if (this.lastError) {
      const message = this.lastError;
      this.lastError = undefined;
      throw new PublicError(`${message} Call the tool again to restart login.`);
    }
    if (!this.pending) {
      this.pending = this.beginLogin().catch(() => {
        this.lastError = "Could not start browser login. Check that the callback port is free and a desktop browser is available, or use SEZNAM_LOGIN_MODE=manual for SSH access.";
        this.stopCallback();
      }).finally(() => { this.pending = undefined; });
    }
    await this.pending;
    if (this.lastError) {
      const message = this.lastError;
      this.lastError = undefined;
      throw new PublicError(message);
    }
    if (this.config.loginMode === "manual") {
      const port = new URL(this.config.redirectUri).port;
      throw new PublicError(`Authentication required. On your own computer, keep an SSH tunnel open: ssh -N -o ExitOnForwardFailure=yes -L ${port}:localhost:${port} <your-ssh-host>. Then open this Seznam login URL in your own browser within three minutes: ${this.authorizationUrl}\nComplete login, then retry this tool. Do not paste the callback URL or authorization code into chat. No mail operation has been performed.`);
    }
    throw new PublicError("Authentication required: a Seznam login window has been opened. Complete login, then call this tool again. No mail operation has been performed.");
  }

  private async token(body: Record<string, string>) {
    const response = await (this.deps.fetch ?? fetch)(endpoints.token, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) {
      let invalidGrant = false;
      try { invalidGrant = (await response.json() as { error?: string }).error === "invalid_grant"; } catch { /* no provider details in errors */ }
      if (invalidGrant) {
        this.session = undefined;
        throw new PublicError("Seznam authorization expired or was revoked. Call the tool again to log in.");
      }
      throw new PublicError("Seznam token exchange failed. Check your OAuth application settings or try again later.");
    }
    return tokenSchema.parse(await response.json());
  }

  private async refresh(): Promise<Credentials> {
    const previous = this.session!;
    const generation = this.generation;
    const tokens = await this.token({ grant_type: "refresh_token", refresh_token: previous.refreshToken! });
    if (this.closed || generation !== this.generation) throw new PublicError("Login was cancelled.");
    if (tokens.scopes && !tokens.scopes.includes("email")) {
      this.session = undefined;
      throw new PublicError("Seznam did not grant the email scope. Call the tool again and authorize mailbox access.");
    }
    this.session = {
      email: previous.email,
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token ?? previous.refreshToken,
      expiresAt: Date.now() + tokens.expires_in * 1000,
    };
    return { email: this.session.email, accessToken: this.session.accessToken };
  }

  private async beginLogin(): Promise<void> {
    // An existing callback listener means the browser flow is already in progress.
    if (this.server) return;
    const redirect = new URL(this.config.redirectUri);
    const { verifier, challenge } = createPkce();
    const state = randomBytes(32).toString("base64url");
    const generation = ++this.generation;
    let processing = false;
    const server = createServer((req, res) => {
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.setHeader("Referrer-Policy", "no-referrer");
      res.setHeader("X-Content-Type-Options", "nosniff");
      const callback = new URL(req.url ?? "/", redirect.origin);
      if (req.method !== "GET" || req.headers.host !== redirect.host || callback.pathname !== redirect.pathname) {
        res.writeHead(404).end("Not found"); return;
      }
      if (callback.searchParams.get("state") !== state) {
        res.writeHead(400).end("Invalid OAuth state. Return to the original login window."); return;
      }
      if (processing) { res.writeHead(409).end("Login is already being processed."); return; }
      processing = true;
      void (async () => {
        try {
          const code = callback.searchParams.get("code");
          if (callback.searchParams.has("error") || !code) throw new PublicError("Seznam login was denied or cancelled.");
          const tokens = await this.token({
            grant_type: "authorization_code", code, code_verifier: verifier,
            client_id: this.config.clientId, redirect_uri: this.config.redirectUri,
          });
          if (!tokens.scopes?.includes("email")) throw new PublicError("Seznam did not grant the email scope.");
          const response = await (this.deps.fetch ?? fetch)(endpoints.user, {
            headers: { Authorization: `Bearer ${tokens.access_token}`, Accept: "application/json" },
            signal: AbortSignal.timeout(20_000),
          });
          if (!response.ok) throw new PublicError("Could not retrieve your Seznam mailbox identity.");
          const user = z.object({ email: z.string().email() }).parse(await response.json());
          if (this.closed || generation !== this.generation) throw new PublicError("Login was cancelled or timed out.");
          this.session = {
            email: user.email, accessToken: tokens.access_token, refreshToken: tokens.refresh_token,
            expiresAt: Date.now() + tokens.expires_in * 1000,
          };
          res.end("Seznam Email connected. You can close this window and retry your email request.");
        } catch (error) {
          if (generation === this.generation) {
            this.lastError = error instanceof PublicError ? error.message : "Could not complete Seznam login.";
          }
          res.writeHead(400).end("Login failed. Return to your MCP client and retry the request.");
        } finally {
          if (generation === this.generation) this.stopCallback();
        }
      })();
    });
    this.server = server;
    server.requestTimeout = 10_000;
    server.headersTimeout = 10_000;
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(Number(redirect.port), "localhost", () => {
        server.removeListener("error", reject);
        server.on("error", () => {
          this.lastError = "OAuth callback listener failed.";
          this.stopCallback();
        });
        resolve();
      });
    });
    this.timer = setTimeout(() => {
      this.generation++;
      this.lastError = "Seznam login timed out.";
      this.stopCallback();
    }, this.deps.timeoutMs ?? 180_000);
    const authorize = new URL(endpoints.authorize);
    authorize.search = new URLSearchParams({
      client_id: this.config.clientId, redirect_uri: this.config.redirectUri,
      response_type: "code", scope: "identity,email", state,
      code_challenge: challenge, code_challenge_method: "S256",
    }).toString();
    this.authorizationUrl = authorize.toString();
    if (this.config.loginMode !== "manual") {
      await (this.deps.openBrowser ?? ((url) => open(url, { wait: false })))(this.authorizationUrl);
    }
  }

  private stopCallback() {
    clearTimeout(this.timer);
    this.server?.close();
    this.server = undefined;
    this.authorizationUrl = undefined;
  }

  invalidate(accessToken: string) {
    // A failing old connection must not discard a newer refreshed session.
    if (this.session?.accessToken === accessToken) this.session = undefined;
  }

  close() {
    this.closed = true;
    this.generation++;
    this.session = undefined;
    this.stopCallback();
  }
}
