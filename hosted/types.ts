/// <reference types="@cloudflare/workers-types" />
import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";

export interface Env {
  ASSETS: Fetcher;
  OAUTH_KV: KVNamespace;
  MAILBOXES: DurableObjectNamespace;
  OAUTH_PROVIDER: OAuthHelpers;
  TOKEN_KEY: string;
  SEZNAM_CLIENT_ID: string;
  PUBLIC_ORIGIN: string;
  ALLOWED_EMAILS: string;
}
