---
layout: guide
lang: cs
title: Propojte svou schránku na Seznamu
---

[English](index.md) · [Zdrojový kód na GitHubu](https://github.com/aichi/email-mcp)

# Propojte svou schránku na Seznamu

Požádejte asistenta, aby našel e-mail, shrnul vlákno nebo připravil odpověď ke kontrole. Máte dvě možnosti připojení:

- **[Spustit server na svém počítači](#local)** pro Codex CLI, Claude Desktop nebo OpenCode. Server spouští přímo aplikace; nepotřebujete hosting.
- **[Připojit se ke vzdálenému serveru](#remote)** z Claude nebo ChatGPT. Pokud vás pozval správce serveru, stačí jeho HTTPS adresa a váš vlastní účet u Seznamu.

<a id="local" name="local"></a>

## Lokálně

### 1. Sestavte server a zaregistrujte aplikaci u Seznamu

Nainstalujte Git a Node.js verze 22 nebo novější. Na počítači, na kterém bude aplikace spouštět MCP server, zadejte:

```sh
git clone https://github.com/aichi/email-mcp.git
cd email-mcp
npm ci
npm run build
```

V tomto adresáři zkopírujte `.env.example` do souboru `.env`. V [administraci OAuth na Seznamu](https://vyvojari.seznam.cz/oauth/admin) zaregistrujte aplikaci. Jako návratovou adresu zadejte **přesně** `http://localhost:3210/oauth/callback`. Aplikace potřebuje oprávnění `identity,email`. Do `.env` zapište její ID jako `SEZNAM_CLIENT_ID`. Heslo do souboru nepatří – přihlásíte se na webu Seznamu.

### 2. Vyberte svou aplikaci

Nahraďte `/absolute/path/to/email-mcp` úplnou cestou ke staženému projektu. Ve Windows lze v ukázce JSON použít například `C:/Users/uzivatel/email-mcp`. Pokud desktopová aplikace příkaz `node` nenajde, zadejte místo něj celou cestu, kterou vypíše `node -p "process.execPath"`.

**Codex CLI.** Přidejte server následujícím příkazem. Spusťte relaci Codexu; příkaz `/mcp` v ní zobrazí dostupné servery.

```sh
codex mcp add seznam-email -- node "--env-file=/absolute/path/to/email-mcp/.env" "/absolute/path/to/email-mcp/dist/index.js"
codex mcp list
```

**Claude Desktop.** V nabídce desktopové aplikace otevřete **Settings → Developer → Edit Config**. Do části `mcpServers` v souboru `claude_desktop_config.json` přidejte položku `seznam-email`; ostatní servery ponechte. Aplikaci úplně ukončete a znovu spusťte.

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

**OpenCode.** Přidejte server do globálního nastavení, aby byl dostupný ve všech projektech. OpenCode načte změnu automaticky.

```sh
opencode mcp add seznam-email --global -- node "--env-file=/absolute/path/to/email-mcp/.env" "/absolute/path/to/email-mcp/dist/index.js"
opencode mcp list
```

### 3. Přihlaste se a ověřte připojení

Napište: **„Vypiš složky v mé schránce na Seznamu.“** První požadavek otevře přihlášení v prohlížeči a vyzve vás, abyste akci zopakovali. Přihlaste se, povolte přístup ke schránce a vraťte se do chatu. Zadejte stejný požadavek znovu. Jakmile uvidíte seznam složek, připojení funguje. Místní server uchovává přihlašovací tokeny pouze v paměti. Po restartu se přihlásíte znovu. Pro počítač bez prohlížeče použijte [návod pro přístup přes SSH](https://github.com/aichi/email-mcp#remote-access-over-ssh).

<a id="remote" name="remote"></a>

## Vzdáleně

Vyžádejte si od správce **úplnou adresu MCP serveru** nebo si [nasaďte vlastní Cloudflare Worker](cloudflare.md). Adresa má tvar `https://your-worker.example.org/mcp` (jde o příklad, nikoli o veřejnou službu). Správce musí vaši e-mailovou adresu přidat na seznam povolených schránek. K připojení nepotřebujete Node.js, SSH tunel ani ID správcovy aplikace u Seznamu.

**Claude (web nebo desktopová aplikace)**

1. Otevřete [Customize → Connectors](https://claude.ai/customize/connectors). Zvolte **Add → Add custom connector** (případně **Custom → Web**). Pokud už konektor přidal správce organizace, vyberte ho a klikněte na **Connect**.
2. Vložte celou adresu včetně `/mcp`. Zvolte **OAuth** a případně **Use Claude’s published identity**. Přidejte konektor a klikněte na **Connect**. Pokud je to potřeba, zapněte ho také pro daný chat.

**ChatGPT (web)**

1. V pracovním prostoru, který povoluje vlastní MCP servery, otevřete **Plugins → + → Add custom MCP server**. Pokud používáte rozhraní Apps, zvolte **Settings → Apps → Create**. Nevidíte-li ani jednu možnost, ověřte u správce oprávnění a dostupnost ve vašem tarifu.
2. Zadejte název **Seznam Email**, úplnou adresu včetně `/mcp` a zvolte **OAuth**. Pokud máte na výběr, použijte zveřejněnou identitu klienta (CIMD); server podporuje i automatickou registraci (DCR). Podle pokynů vytvořte plugin nebo načtěte seznam nástrojů a vyberte jej v chatu.

**Dokončení připojení.** Až vás aplikace vyzve k propojení účtu, zkontrolujte její název a návratovou adresu. Klikněte na **Continue to Seznam**, přihlaste se ke své **povolené** schránce a po návratu do chatu požádejte o výpis složek. Každý uživatel připojuje vlastní účet. Pokud vaše schránka nemá přístup, požádejte správce o její přidání na seznam.

## Vyzkoušejte v chatu

| Co chcete udělat | Příklad zadání |
| --- | --- |
| Číst bez označení zprávy jako přečtené | „Vypiš poslední tři nepřečtené e-maily a shrň ten nejnovější.“ |
| Připravit odpověď | „Připrav koncept odpovědi na tu zprávu a potvrď úterní termín. Nic neodesílej.“ |
| Zkontrolovat a odeslat koncept | „Ukaž mi uložený koncept a příjemce.“ Po kontrole: „Odešli ten koncept.“ |
| Pracovat s přílohami | „Jaké přílohy jsou v této zprávě?“ Viz [podporované formáty a velikosti](attachments.md). |

Vytvořením konceptu e-mail neodešlete. Příkaz k odeslání už ale odešle skutečnou zprávu. Pokud výsledek odeslání není jistý, zkontrolujte nejprve složku Odeslané.

**Dokumentace aplikací:** [Codex MCP](https://developers.openai.com/codex/mcp) · [Lokální servery v Claude Desktop](https://modelcontextprotocol.io/docs/develop/connect-local-servers) · [OpenCode MCP](https://opencode.ai/docs/mcp-servers) · [Vlastní konektory v Claude](https://support.claude.com/en/articles/11175166) · [Vlastní MCP servery v ChatGPT](https://help.openai.com/en/articles/12584461).
