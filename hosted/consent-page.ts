import type { ConsentDescription } from "@cloudflare/workers-oauth-provider";

const escape = (value: string) => value.replace(/[&<>"']/g, char => `&#${char.charCodeAt(0)};`);

function clientLabel(domain?: string): [string, string] {
  // Only published client metadata establishes a domain. A registered name or callback alone does not.
  switch (domain) {
    case "chatgpt.com":
    case "chat.openai.com": return ["ChatGPT", "OpenAI"];
    case "claude.ai":
    case "claude.com": return ["Claude", "Anthropic"];
    default: return ["Your app", "MCP client"];
  }
}

export function consentPolicy(redirectUri: string): string {
  // Browsers also apply form-action to redirects: approval goes to Seznam, denial to the registered callback.
  const { origin } = new URL(redirectUri);
  const callback = /^https?:\/\/(?:[a-z0-9.-]+|\[[0-9a-f:]+\])(?::\d+)?$/i.test(origin) ? ` ${origin}` : "";
  return `default-src 'none'; img-src 'self'; style-src 'self'; form-action 'self' https://login.seznam.cz${callback}; frame-ancestors 'none'; base-uri 'none'`;
}

export function consentPage(client: ConsentDescription, handle: string): string {
  const [app, publisher] = clientLabel(client.clientDomain);
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="theme-color" content="#fff8f0">
  <title>Link your mailbox · Seznam Email MCP</title>
  <link rel="icon" href="/icon.svg" type="image/svg+xml">
  <link rel="stylesheet" href="/consent.css">
</head>
<body>
  <main>
    <header>
      <img class="brand" src="/icon.svg" width="76" height="76" alt="">
      <p class="wordmark">Seznam Email MCP</p>
      <h1>Link your mailbox</h1>
      <p class="intro">Use your app to read and search Seznam Email, open attachments, and draft replies. Linking also lets the app send email on your behalf.</p>
    </header>

    <ol class="connection" aria-label="How your mailbox connects">
      <li>
        <span class="node app"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 11a7 7 0 0 1-7 7H8l-5 3V9a6 6 0 0 1 6-6h5a6 6 0 0 1 6 6zM7.5 8.5h8m-8 4h5"/></svg></span>
        <strong>${app}</strong><small>${publisher}</small>
      </li>
      <li>
        <span class="node bridge"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m10 14 4-4m-5.5 2-1.6 1.6a3.5 3.5 0 0 0 5 5l2.8-2.8a3.5 3.5 0 0 0 0-5m.8 1.2 1.6-1.6a3.5 3.5 0 0 0-5-5L9.3 8.2a3.5 3.5 0 0 0 0 5"/></svg></span>
        <strong>Email MCP</strong><small>Connector</small>
      </li>
      <li>
        <span class="node mailbox"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="3"/><path d="m4 7 7 5.5a1.6 1.6 0 0 0 2 0L20 7"/></svg></span>
        <strong>Seznam Email</strong><small>Your mailbox</small>
      </li>
    </ol>

    <dl class="request">
      <dt>Requesting app</dt><dd><bdi>${escape(client.clientName)}</bdi></dd>
      <dt>Client domain</dt><dd>${client.clientDomain ? `<bdi>${escape(client.clientDomain)}</bdi>` : "Self-registered · name not verified"}</dd>
      <dt>Return destination</dt><dd><bdi>${escape(client.redirectHost)}</bdi></dd>
    </dl>
    ${client.redirectIsLoopback ? '<p class="local-note">Access will return to an app on this computer. Continue only if you started the connection there.</p>' : ""}

    <form method="post" action="/authorize">
      <input type="hidden" name="handle" value="${escape(handle)}">
      <button class="primary" type="submit" name="decision" value="approve">Continue to Seznam <span aria-hidden="true">→</span></button>
      <button class="secondary" type="submit" name="decision" value="deny">Cancel</button>
    </form>
    <p class="next-step">You’ll sign in on Seznam, then return to your app.</p>

    <details>
      <summary>About this connection</summary>
      <p>Only invited mailboxes can connect to this private installation. Access and refresh tokens are stored encrypted on Cloudflare. The connector can read messages up to 512 KiB and retrieve attachments up to 64 KiB.</p>
    </details>
  </main>
</body>
</html>`;
}
