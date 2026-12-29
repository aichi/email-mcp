# Release versioning

- Increment the patch component once per released or deployed change set.
- `package.json` is the version source of truth. Keep its version and the root version entries in `package-lock.json` synchronized. `src/version.ts` supplies both local and hosted MCP versions; do not hard-code a separate version.
- Verify version reporting with the MCP initialization test and the deployed `X-Seznam-MCP-Version` header/root page.
- A version bump does not guarantee that ChatGPT refreshes its cached tool catalog.
- Do not commit, tag, or push unless the user requests it.

# Deployment configuration

- Keep Worker origins, mailbox allowlists and actual resource IDs out of publishable files. Cloudflare runtime settings live on the Worker; install-specific resource bindings belong in the ignored `hosted/wrangler.local.jsonc`.
