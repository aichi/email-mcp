---
layout: guide
lang: en
title: Connect your Seznam mailbox
---

[Česky](cs.md) · [Source on GitHub](https://github.com/aichi/email-mcp)

# Connect your Seznam mailbox

Ask your assistant to find an email, summarize a thread, or prepare a reply you can review. Choose how to connect:

- **[Run locally](#local)** with Codex CLI, Claude Desktop, or OpenCode. Your client starts the server on your computer; no hosting account is needed.
- **[Connect a hosted mailbox](#remote)** from Claude or ChatGPT. If someone has invited you to their server, you only need its HTTPS address and your own Seznam login.

## Local

### 1. Build the server and register with Seznam

Install Git and Node.js 22 or newer. Run these commands on the computer where your MCP client will start the server:

```sh
git clone https://github.com/aichi/email-mcp.git
cd email-mcp
npm ci
npm run build
```

Copy `.env.example` to `.env` in this folder. In [Seznam’s OAuth administration](https://vyvojari.seznam.cz/oauth/admin), register an application with the **exact** callback `http://localhost:3210/oauth/callback` and access to the `identity,email` scopes. Put its client ID in `.env` as `SEZNAM_CLIENT_ID`. Leave your password out of this file; you’ll sign in on Seznam’s website.

### 2. Pick your client

Replace `/absolute/path/to/email-mcp` with your checkout’s full path. On Windows, paths such as `C:/Users/you/email-mcp` also work in the JSON example. If a desktop app cannot find `node`, use the full path printed by `node -p "process.execPath"` as the command.

**Codex CLI.** Register the server, start a Codex session, and use `/mcp` to see the available servers.

```sh
codex mcp add seznam-email -- node "--env-file=/absolute/path/to/email-mcp/.env" "/absolute/path/to/email-mcp/dist/index.js"
codex mcp list
```

**Claude Desktop.** In the desktop application menu, open **Settings → Developer → Edit Config**. Add `seznam-email` under `mcpServers` in `claude_desktop_config.json`, keeping any other servers. Fully quit and reopen Claude Desktop.

```json
{
  "mcpServers": {
    "seznam-email": {
      "command": "node",
      "args": ["--env-file=/absolute/path/to/email-mcp/.env", "/absolute/path/to/email-mcp/dist/index.js"]
    }
  }
}
```

**OpenCode.** Add the command to your global configuration so it’s available in any project. OpenCode picks up the change automatically.

```sh
opencode mcp add seznam-email --global -- node "--env-file=/absolute/path/to/email-mcp/.env" "/absolute/path/to/email-mcp/dist/index.js"
opencode mcp list
```

### 3. Sign in and check the connection

Ask **“List my Seznam mail folders.”** The first call opens Seznam in your browser and asks you to retry. Sign in, approve mailbox access, then ask the same question again. A list of your folders confirms that the connection works. Local tokens stay in memory, so restarting the server requires a new login. If the server runs on a machine without a browser, use the [SSH login instructions](https://github.com/aichi/email-mcp#remote-access-over-ssh).

## Remote

Get the **full MCP URL** from the operator, or [deploy your own Cloudflare Worker](cloudflare.md). It will look like `https://your-worker.example.org/mcp` (an example, not a public service). The operator must allow your Seznam email address. You don’t need Node.js, an SSH tunnel, or the operator’s Seznam client ID to connect.

**Claude (web or desktop)**

1. Open [Customize → Connectors](https://claude.ai/customize/connectors). Choose **Add → Add custom connector** (or **Custom → Web**). If your organization already added it, select it and click **Connect** instead.
2. Paste the full `/mcp` URL. Select **OAuth** and, if offered, **Use Claude’s published identity**. Add the connector and click **Connect**. Enable it for the conversation if needed.

**ChatGPT (web)**

1. In a workspace that permits custom MCP servers, open **Plugins → + → Add custom MCP server**. If your workspace has the Apps interface instead, use **Settings → Apps → Create**. If neither option appears, check your role and plan with your workspace administrator.
2. Name it **Seznam Email**, enter the full `/mcp` URL, and choose **OAuth**. Use the published client identity (CIMD) when offered; automatic registration (DCR) is also supported. Create the plugin or scan its tools as prompted. Select it in a chat.

**Finish linking.** When the client prompts you to connect, check the requesting app and return destination. Choose **Continue to Seznam**, sign in to your **allowlisted** mailbox, then return to the chat and ask for your mail folders. Each person links their own account. If the operator hasn’t allowed your address, ask them to update the allowlist rather than sharing someone else’s credentials.

## Try it

| What you want | What to ask |
| --- | --- |
| Read without marking messages as read | “List my last three unread messages and summarize the newest one.” |
| Prepare a reply | “Draft a reply to that message confirming Tuesday. Don’t send it.” |
| Review, then send | “Show me the saved draft and its recipients.” After reviewing: “Send that draft.” |
| Work with files | “Which attachments are in that message?” See [attachment formats and limits](attachments.md). |

Creating a draft doesn’t send it. Sending submits real email. If a send result is uncertain, check Sent before asking to send again.

**Client documentation:** [Codex MCP](https://developers.openai.com/codex/mcp) · [Claude Desktop local servers](https://modelcontextprotocol.io/docs/develop/connect-local-servers) · [OpenCode MCP](https://opencode.ai/docs/mcp-servers) · [Claude custom connectors](https://support.claude.com/en/articles/11175166) · [ChatGPT custom MCP servers](https://help.openai.com/en/articles/12584461).
