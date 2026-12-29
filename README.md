# Seznam Email MCP

Connect an MCP client to your Seznam mailbox to search and read email, work with attachments, write drafts, and send messages. The server uses Seznam OAuth and standard IMAP/SMTP.

**User guide: [English](docs/index.md) · [Česky](docs/cs.md).** Follow the steps for your client, from connecting your mailbox to reviewing your first draft.

- **Local (stdio):** Follow the quick start below. One process serves one mailbox; access and refresh tokens stay in memory.
- **Remote (HTTPS):** [Deploy a Cloudflare Worker](docs/cloudflare.md) for ChatGPT, Claude, or another OAuth-capable MCP client. You control the mailbox allowlist, and sessions persist encrypted. There is no shared public endpoint.

## Quick start

Requires Node.js 22+ and a browser for authorization. The browser can run on the server machine, or on your own computer using the SSH tunnel described below.

```sh
npm ci
npm run build
```

### 1. Register a Seznam OAuth application

Open [Seznam developer administration](https://vyvojari.seznam.cz/oauth/admin), sign in and register an application.

- Copy its **client ID**.
- Configure this exact redirect/callback URL:

  ```text
  http://localhost:3210/oauth/callback
  ```

- The application must be allowed to request **`identity,email`**. The `email` scope is mailbox access; `identity` alone is insufficient.
- This implementation uses authorization code + **PKCE S256**, so it does not need a client secret. Do not put secrets in chat or in MCP tool arguments.
- If the administration UI does not allow the `email` scope for your application, confirm eligibility with Seznam before continuing.

Seznam documents an HTTP redirect exception specifically for **`localhost`**. Do not substitute `127.0.0.1`. A different port can be configured, but the registered callback and server configuration must match exactly.

Create `.env` using `.env.example` as a template and fill in `SEZNAM_CLIENT_ID`. `.env` is git-ignored. It stores configuration, not login tokens.

### 2. Add it to your MCP client

For clients using an `mcpServers` configuration:

```json
{
  "mcpServers": {
    "seznam-email": {
      "command": "node",
      "args": [
        "--env-file=/absolute/path/to/email-mcp/.env",
        "/absolute/path/to/email-mcp/dist/index.js"
      ]
    }
  }
}
```

Use absolute paths so this works regardless of the client's working directory. With OpenCode, register the local server from the command line:

```sh
opencode mcp add seznam-email --global -- node "--env-file=/absolute/path/to/email-mcp/.env" "/absolute/path/to/email-mcp/dist/index.js"
opencode mcp list
```

Claude Desktop must be fully quit and reopened after editing its configuration. OpenCode reloads its MCP configuration on save.

### 3. Log in

Ask the client to list your mail folders.

1. The first tool call starts a loopback callback listener and opens Seznam in your default browser.
2. The tool returns an authentication-required result immediately. This avoids client timeouts while you sign in.
3. Sign in and consent to mailbox access. The callback confirms connection.
4. Ask the client to retry the request.

Tokens are refreshed automatically while the process is running. Restarting the server loses them and starts a new OAuth authorization flow next time. An existing Seznam browser session may let you authorize without typing your password again; this application does not force a fresh password prompt.

Login expires after three minutes. Only one browser login is started for concurrent calls. The callback listener closes after completion/failure/timeout. Tokens and authorization codes are never returned in MCP results or logged.

Run this on your desktop for automatic browser opening. For SSH/headless usage, use manual login below.

### Remote access over SSH

If the stdio server runs on a machine without a browser, set `SEZNAM_LOGIN_MODE=manual` in its `.env` and restart your MCP client.

On the computer with your browser, open a tunnel to the machine running the MCP server. Replace `user@server.example.com` with your SSH login or host alias:

```sh
ssh -N -o ExitOnForwardFailure=yes -L 3210:localhost:3210 user@server.example.com
```

Leave the tunnel running and ask the client to list your folders. Open the Seznam login link in your browser within three minutes. After sign-in, Seznam redirects to `http://localhost:3210/oauth/callback`; SSH forwards that request to the server. When the browser confirms the connection, retry the folder listing. If the link expires, request a fresh one.

If you change the callback port, use that port on both sides of the tunnel and in the registered `localhost` callback. Never paste callback URLs, authorization codes, or tokens into chat. The HTTPS deployment does not need an SSH tunnel.

## Tools

| Tool | Behavior |
| --- | --- |
| `list_folders` | Lists selectable folders and special-use roles. |
| `list_emails` | Lists metadata in descending UID order, with pagination. |
| `get_email` | Reads text/HTML and attachment metadata without marking mail read. |
| `search_emails` | Searches one folder using structured IMAP criteria combined with AND. |
| `create_draft` | Appends a MIME message with the `\Draft` flag. |
| `update_draft` | Replaces all draft content and returns a new message reference. |
| `send_email` | Immediately submits an email through SMTP with OAuth. |
| `send_draft` | Sends the reviewed saved MIME draft, preserving attachments; removes the unchanged draft after all recipients are accepted. |
| `get_attachment` | Returns attachment bytes up to 64 KiB as an embedded MCP binary resource, plus metadata/checksum, without marking mail read. |
| `get_signature` | Shows the current mailbox's MCP signature and persistence mode. |
| `extract_signature` | Previews text after a standalone `--` separator in an email sent by the current mailbox; does not save. |
| `set_signature` | Saves user-approved signature text for this mailbox; empty text clears it. |

### References and pagination

Message references contain all three identifying fields:

```json
{ "folder": "INBOX", "uidValidity": "123456", "uid": 42 }
```

Keep them intact. References are rejected if UIDVALIDITY changes. To get the next page, use `nextBeforeUid` as `beforeUid`, and pass the returned `uidValidity`. A null `nextBeforeUid` means there is no further page. Ordering is mailbox arrival/UID order, not the sender's Date header.

Example search arguments:

```json
{
  "folder": "INBOX",
  "limit": 20,
  "criteria": {
    "from": "person@example.com",
    "unread": true,
    "since": "2026-10-01",
    "before": "2026-11-01"
  }
}
```

`since` is inclusive; `before` is exclusive. Search also supports `to`, `subject`, and `text`. Matching, including sensitivity to diacritics, follows Seznam's IMAP search semantics rather than webmail query syntax.

### Composing and sending

**Formatted HTML is the default**, even when the client supplies only `text`. Plain text is escaped and line breaks are preserved; a text alternative is included. Set `message.format` to `"text"` for plain-text-only mail. Explicit HTML is retained and a text fallback is derived if needed.

For a reply, set `message.replyToMessage` to the original message ref and supply only the new reply body. The server reads the original without marking it read, fills an omitted subject/recipient (Reply-To preferred, or original recipients for mail sent by yourself), and sets `In-Reply-To` and `References`. Explicit recipients are respected; reply-all is not inferred. By default the message layout is **new reply → saved signature → labeled original-message quote**. Original content is converted to text and escaped in HTML, so original scripts, remote images and attachments are not copied. `quoteOriginal: false` omits the visible quote but keeps threading. A source without Message-ID is rejected for automatic threading.

### Forwarding

Both `create_draft` and `send_email` accept `message.forwardMessage` with the original message reference. Supply new recipients explicitly and only the new introduction in `text`/`html`. An omitted subject becomes `Fwd: <original subject>`. The server inserts introduction → saved signature → labeled forwarded message with From/Date/To/Cc/Subject, and copies original attachments into the new MIME message. It does not include the original Bcc header, infer recipients, mark the original read, or copy reply-threading headers. Existing content in the original body may itself contain addresses/history; forwarding does not redact that content.

```json
{
  "message": {
    "to": ["recipient@example.com"],
    "text": "Please see the message below.",
    "forwardMessage": { "folder": "INBOX", "uidValidity": "1", "uid": 42 }
  }
}
```

Use these arguments with `create_draft`, or add `requestId` for direct `send_email`. No client-side attachment download or base64 is required for files copied from the original. New supplied base64 attachments can be included too, under the combined 20-part / hosted 64 KiB / local 5 MiB limits. Oversized forwards are rejected before APPEND or SMTP. The original source must fit the reading limit (hosted 512 KiB, local 10 MiB).

`includeOriginalAttachments: false` omits original files and inline images. In plain-text mode (`format: text`), original inline images become ordinary attachments. HTML forwards preserve a small formatting subset and copied CID images, remapping original Content-IDs; scripts, forms, remote images, embedded objects, arbitrary attributes and styles are dropped. Complex layouts may change. `quoteOriginal` is a reply option and does not remove forwarded content. Choose either `replyToMessage` or `forwardMessage`, not both. Forward-as-`.eml` is not implemented.

### Per-user signatures

The MCP cannot read Seznam webmail's signature setting through IMAP/SMTP. It maintains its own signature:

1. User chooses one of their sent emails (for example by subject).
2. `extract_signature` previews text after a single unquoted line containing `--` (optional trailing whitespace). It refuses another sender, multiple separators, missing/empty separators, or obvious quoted history.
3. Show the candidate to the user; call `set_signature` only after approval of the text. `get_signature` shows the saved value; an empty value clears it.

Only text is imported, not original HTML styling, logos or inline images. Arbitrary HTML signature extraction is deliberately not guessed. The text is safely formatted when included in HTML email. This changes only the MCP setting, not Seznam webmail. Hosted signatures are encrypted in the user's Durable Object and persist across restarts; local signatures are scoped to the authenticated email in process memory and are cleared on restart.

New drafts and direct sends include the saved signature by default; `includeSignature: false` omits it. `send_draft` transmits stored MIME as-is and never adds another signature. Full draft replacement defaults to not adding a signature again; set `includeSignature: true` only when supplying newly written content without the old signature/history.

### Message input

`create_draft`, `update_draft`, and `send_email` take a `message` object:

```json
{
  "to": ["person@example.com"],
  "cc": [],
  "bcc": [],
  "subject": "Hello",
  "text": "Plain-text body",
  "html": "<p>Optional HTML body</p>"
}
```

The sender is always the authenticated mailbox. Replies may specify `inReplyTo` and a `references` array of message IDs. Drafts may have no recipients; sending requires at least one. Maximum 100 total recipients.

`update_draft` takes `ref` plus the complete replacement `message`. Omitted fields are reset to defaults, not preserved. It only updates `\Draft` messages in the detected Drafts folder. It appends the replacement first, then uses UID-targeted deletion of the original; if cleanup fails, the result reports both drafts may exist. Avoid editing the same draft concurrently in webmail.

`send_email` also requires a caller-generated UUID `requestId`. Use the same ID and identical content when retrying; different content with the same ID is rejected. If SMTP submission has an uncertain outcome, check Sent and the recipient before attempting another send. The local server remembers up to 1,000 attempts per process and forgets them on restart. The hosted server stores retry records per mailbox across restarts and has no application-level send-attempt cap.

`send_email` does not delete a draft; use `send_draft` for that workflow. SMTP acceptance is distinguished from final delivery and rejected recipients are returned. Bcc is excluded from the transmitted message headers and retained in private drafts/Sent copies.

### Attachments and sending a saved draft

To attach a file, put its base64-encoded bytes in `message.attachments`. The server accepts up to 20 parts, totaling at most 5 MiB locally or 64 KiB on the hosted server. See the [attachment guide](docs/attachments.md) for file and inline-image examples, forwarding, and retrieval.

To send an existing draft, read it with `get_email` first. Review its recipients and content, then call `send_draft` with its `ref`, returned `sourceSha256` as `expectedSha256`, and a new UUID `requestId`. A changed draft is rejected before submission. Sending preserves the stored MIME body and attachments, removes Bcc headers from the transmitted message, and uses Bcc recipients in the SMTP envelope. The private Sent copy retains those headers. Do not edit the draft concurrently in webmail; IMAP does not offer an atomic read/send/delete transaction.

After all recipients are accepted, `send_draft` checks that the draft is unchanged and deletes only that UID. Partial recipient rejection retains the draft; cleanup failure is reported as a warning. A retained draft does not mean the message was never sent. Reuse the same request ID for retries and check delivery before taking further action.

### Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `SEZNAM_CLIENT_ID` | Required | Your registered OAuth application's client ID. |
| `SEZNAM_REDIRECT_URI` | `http://localhost:3210/oauth/callback` | Registered local callback. |
| `SEZNAM_LOGIN_MODE` | `browser` | `browser` opens a browser locally; `manual` returns a login URL for use with an SSH tunnel. |
| `SEZNAM_DRAFTS_FOLDER` | Auto-detected | Override with a path from `list_folders`. |
| `SEZNAM_SENT_FOLDER` | Auto-detected | Override with a path from `list_folders`. |
| `SEZNAM_SENT_COPY_MODE` | `append` | `append` saves a Sent copy using IMAP; `server` relies on provider behavior. |

Check Sent after your first live send. If Seznam automatically saves a copy, set `SEZNAM_SENT_COPY_MODE=server` to avoid duplicates. A Sent-copy failure is reported as a warning after successful SMTP submission, never as an instruction to resend.

IMAP uses `imap.seznam.cz:993`; SMTP uses `smtp.seznam.cz:465`, with TLS certificate validation. ImapFlow chooses the server-advertised OAuth mechanism (currently preferring OAUTHBEARER over XOAUTH2). Nodemailer uses XOAUTH2 for SMTP. There is no password fallback.

## Limits

- Reading messages and updating or sending saved drafts requires the MIME source to fit within 10 MiB locally or 512 KiB on Cloudflare. Returned bodies are truncated according to `maxBodyChars`.
- Drafts with existing attachments can be read and sent. To edit one, create a replacement explicitly or use your mail client; `update_draft` refuses to discard the attachments.
- Search is per folder. Only the requested page of metadata is fetched, though the set of matching UIDs may be large.

## Development

```sh
npm run check
npm test
npm run build
npm audit
```

`npm run dev` runs the local server from TypeScript; `npm start` runs the compiled stdio server. Both wait for an MCP client and reserve stdout for protocol traffic. The test suite uses simulated OAuth and mail services; no mailbox credentials are needed to run it.

Both server modes report the version in `package.json`. The hosted root page and `X-Seznam-MCP-Version` response header also identify the deployed version. See the [hosting architecture](docs/hosting.md) for the storage and authorization requirements of a remote deployment.

## License

[MIT](LICENSE).

## References

- [Seznam OAuth scopes](https://vyvojari.seznam.cz/oauth/scopes?lang=en)
- [Seznam OAuth flow, PKCE and refresh](https://vyvojari.seznam.cz/oauth/doc)
- [Seznam mail-client server settings](https://o-seznam.cz/napoveda/email/mohlo-by-se-hodit/postovni-programy-a-aplikace/)
- [OpenAI MCP servers](https://developers.openai.com/apps-sdk/build/mcp-server)
- [OpenAI MCP authentication](https://developers.openai.com/apps-sdk/build/auth)
