---
layout: guide
lang: en
title: Self-host on Cloudflare
---

# Self-host on Cloudflare

Each installation has its own HTTPS endpoint, Seznam OAuth app, mailbox allowlist and storage. The endpoint must be reachable by remote MCP clients and their browsers for OAuth; no mailbox can link or use tools unless its Seznam-verified address is on your allowlist. This project does not offer a public demo.

## First deployment

1. Use Node.js 22+ and a Cloudflare account with Workers, KV, SQLite-backed Durable Objects and a Workers subdomain enabled. From the repository root:

   ```sh
   npm ci
   npx wrangler@4.45.0 login
   npx wrangler@4.45.0 whoami
   cp hosted/wrangler.example.jsonc hosted/wrangler.local.jsonc
   ```

2. In your Cloudflare account, create a KV namespace for OAuth client registrations and grants (Storage & databases → KV). In **`hosted/wrangler.local.jsonc`**, enter its ID under `OAUTH_KV` and choose your Worker `name`. Leave the `MAILBOXES` binding and `v1` migration intact. Wrangler uses this file to bind resources at deploy time; a Worker environment variable cannot substitute for a KV binding. The local file is Git-ignored.

3. Bundle and deploy:

   ```sh
   npm run deploy:cloudflare -- --dry-run
   npm run deploy:cloudflare
   ```

   Use the **HTTPS origin printed by Wrangler**, with no path or trailing slash. The initial Worker refuses access until configured. Under [Seznam OAuth administration](https://vyvojari.seznam.cz/oauth/admin), register your own application with the exact callback **`<origin>/callback`** and permission to request `identity,email`. Use the application's client ID; PKCE is used instead of a client secret.

4. In **Workers & Pages → your Worker → Settings → Variables and Secrets**, set these four bindings and apply/deploy the settings:

   | Name | Value |
   | --- | --- |
   | `PUBLIC_ORIGIN` | Text: the exact HTTPS origin from step 3. Used for issuer, audience and callback checks. |
   | `ALLOWED_EMAILS` | Secret or text: comma-separated full Seznam-verified addresses you permit. An empty list authorizes nobody. Changes apply to existing connections on their next request. |
   | `SEZNAM_CLIENT_ID` | Your Seznam application's client ID. |
   | `TOKEN_KEY` | Secret: a base64-encoded random 32-byte key. Generate once for a **new** instance with `openssl rand -base64 32`; keep a private backup. |

   The template sets `keep_vars: true`, so subsequent code deployments retain dashboard variables. Secrets stay on Cloudflare. The local stdio `.env` is separate and is not uploaded.

5. Add **`<origin>/mcp`** to an OAuth-capable remote MCP client. For new ChatGPT or Claude connections, use the client's published identity (CIMD) if available; dynamic client registration is also supported. Confirm the client and return destination on the consent screen, sign in with an allowlisted mailbox, then list folders. There is no SSH tunnel in hosted mode.

## Verify and update

```sh
export MCP_ORIGIN='https://your-worker.example.org' # replace with your actual origin
curl -si "$MCP_ORIGIN/"                            # page and X-Seznam-MCP-Version
curl -si "$MCP_ORIGIN/mcp"                         # 401 with OAuth discovery challenge
node hosted/smoke.mjs                              # registers a synthetic OAuth client on that origin
```

The smoke test checks OAuth discovery, the consent page, and the redirect to Seznam. It stops before login and does not send mail. To check mailbox access, connect an allowlisted account from your MCP client and ask it to list your folders.

To update an installation, run `npm ci` and `npm run deploy:cloudflare` with its existing `hosted/wrangler.local.jsonc`. Keep the same Worker, KV namespace, Durable Object binding, `PUBLIC_ORIGIN`, and `TOKEN_KEY` so linked accounts and send records remain usable. Keep a private backup of the configuration and apply any new bindings or migrations from the template before deploying. Compare the version header with `package.json` afterward.

## Behavior and limits

- The front Worker authorizes every MCP request. Each stable Seznam user ID routes to a separate Durable Object; access/refresh tokens, signatures and successful send results are encrypted with mailbox-bound AES-256-GCM.
- Requests within one mailbox are serialized. A send reservation is written **before** SMTP so a retry after an uncertain outcome cannot submit again. Send records persist without automatic expiry; storage use grows with unique sends. There is no application-level hourly or lifetime send-attempt cap on allowlisted mailboxes. Provider quotas still apply.
- A temporary Seznam token-service outage leaves the account linked. A revoked or expired authorization requires reconnecting. MCP access tokens last one hour; refresh grants last seven days. Linked dynamic client registrations survive reconnects, and unused registrations expire after 30 days.
- Hosted limits: 512 KiB raw MIME source when reading, 64 KiB total outgoing attachments, 64 KiB per retrieved attachment, 128 KiB message JSON and 160 KiB HTTP requests. Attachments are returned through authenticated MCP; there are no public file URLs.
- Invocation logging is disabled to avoid retaining mail content and OAuth query parameters. See the [hosting architecture](hosting.md) for details on account isolation, storage, and routing.
