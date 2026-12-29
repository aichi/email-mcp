import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { SeznamAuth } from "./auth.js";
import { loadConfig } from "./config.js";
import { MailService } from "./mail.js";
import { createMcpServer } from "./server.js";

async function main() {
  const config = loadConfig();
  const auth = new SeznamAuth(config);
  const server = createMcpServer(new MailService(auth, config));
  const shutdown = () => {
    auth.close();
    void server.close().finally(() => process.exit(0));
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  process.stdin.once("end", shutdown);
  await server.connect(new StdioServerTransport());
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Unable to start Seznam Email MCP.");
  process.exitCode = 1;
});
