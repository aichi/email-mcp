---
layout: guide
lang: en
title: Email attachments
---

# Email attachments

## Attach a file

Pass the file's bytes as canonical base64 in `message.attachments`. This `create_draft` input attaches a text file containing `Hello!` followed by a newline:

```json
{
  "message": {
    "to": ["recipient@example.com"],
    "subject": "Meeting notes",
    "text": "The notes are attached.",
    "attachments": [
      {
        "filename": "notes.txt",
        "contentType": "text/plain",
        "contentBase64": "SGVsbG8hCg=="
      }
    ]
  }
}
```

Use the same `message` with `send_email` and add a caller-generated UUID `requestId` to send directly. Supply actual encoded bytes, without a `data:` prefix. The server does not open file paths, resolve client file IDs, or download URLs.

For an inline image, set `contentId` on the attachment and refer to it from `message.html`, for example `<img src="cid:chart" alt="Quarterly sales">` for `contentId: "chart"`. The [HTML draft example](https://github.com/aichi/email-mcp/blob/main/examples/czech-html-draft.json) contains a complete PNG as an ordinary attachment. To display it inline, add the matching content ID and image tag; replace its recipient before use.

## Forward, send, or retrieve existing attachments

- **Forward:** Set `message.forwardMessage` to the original message reference and supply new recipients. The server copies attachments and inline images by default, without the client downloading or re-encoding them. Set `includeOriginalAttachments: false` to omit them.
- **Send a saved draft:** Read it with `get_email`, review it, then pass its `ref` and `sourceSha256` (as `expectedSha256`) to `send_draft` with a fresh `requestId`. The stored MIME message already contains the attachments.
- **Retrieve:** `get_email` lists the zero-based attachment indexes. Pass the message `ref` and an `index` to `get_attachment` to receive an embedded MCP binary resource plus its filename, MIME type, size, and SHA-256. No public download link is created, and the read does not mark the message as seen.

| Limit | Local stdio | Cloudflare |
| --- | --- | --- |
| Outgoing attachments per message, including copied parts | 20 | 20 |
| Combined outgoing attachment bytes, **after decoding** | 5 MiB | 64 KiB |
| Single attachment returned by `get_attachment` | 64 KiB | 64 KiB |
| MIME source read by the server | 10 MiB | 512 KiB |

The source-message limit also applies when retrieving one small attachment from a larger message. For files beyond these limits, use your mail client.
