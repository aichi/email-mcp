---
layout: guide
lang: en
title: Hosted architecture and portability
---

# Hosted architecture and portability

The [Cloudflare deployment](cloudflare.md) is the supported remote host. The local stdio server and hosted server share message schemas, MIME composition, IMAP/SMTP operations and the MCP catalog in `src/`.

There are two authorization relationships: the client receives an MCP resource token from the host, while the host uses Seznam OAuth to access the user's mailbox. The Seznam refresh token never goes to the MCP client. Route requests using the **verified stable Seznam user ID**, checking the verified address against the current allowlist on each request. Folder names, message references and tool arguments are not account identities.

| Component | Responsibility |
| --- | --- |
| `hosted/index.ts` | Cloudflare HTTP entrypoint: OAuth provider/KV, consent, client and scope checks, account allowlist, input-size limits and routing to a mailbox object. |
| `hosted/mailbox.ts` | Cloudflare adapter: per-account serialization, SQLite-backed Durable Object storage, and Cloudflare socket configuration. |
| `hosted/mailbox-service.ts` | Provider-independent account service: Seznam session refresh, signatures, durable send reservations/results and stateless MCP over standard `Request`/`Response`. It takes a mailbox-scoped `MailboxStorage`, a stable encryption context, and settings. |
| `hosted/seznam.ts`, `hosted/crypto.ts` | Upstream token exchange and mailbox-bound encryption, independent of the hosting provider. |

## Implementing another host

A future AWS deployment could implement `MailboxStorage` with DynamoDB. The contract is stronger than an eventually consistent key/value cache:

1. Authenticate and authorize at the HTTP entrypoint, including OAuth discovery, PKCE, resource binding, consent, allowlist and request limits. The Cloudflare OAuth provider's KV registrations and grants are **separate** from mailbox storage. A new host must supply its own compatible authorization server or adapter.
2. Partition mailbox storage by authenticated identity. Supply a stable per-mailbox encryption context and a persistent secret from the deployment's secret manager. Use native Node TLS on a Node host; verify outbound IMAP 993 and SMTP 465.
3. Serialize the **whole** mailbox operation, including linking, token refresh, SMTP and result persistence, across all processes serving that mailbox. A process-local mutex across multiple instances is insufficient. Different mailboxes may proceed independently.
4. Reads must observe the latest completed write. `put(entries)` must atomically persist all keys before returning (for example, both request-ID and draft reservations). Unknown send outcomes remain reserved. Acknowledge a successful send only after its result is durable; never retry SMTP merely because a process restarted.

No AWS deployment or storage provisioning is included. Provider adapters can be tested using the same mailbox replay, isolation and token-refresh cases as the Cloudflare implementation.
