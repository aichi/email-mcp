import { z } from "zod";

export interface Config {
  clientId: string;
  redirectUri: string;
  loginMode?: "browser" | "manual";
  draftsFolder?: string;
  sentFolder?: string;
  maxMessageBytes?: number;
  maxAttachmentBytes?: number;
  sentCopyMode: "append" | "server";
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const clientId = env.SEZNAM_CLIENT_ID?.trim();
  if (!clientId) throw new Error("Set SEZNAM_CLIENT_ID after registering your Seznam OAuth application. See README.md.");
  const redirectUri = env.SEZNAM_REDIRECT_URI ?? "http://localhost:3210/oauth/callback";
  const url = new URL(redirectUri);
  if (url.protocol !== "http:" || url.hostname !== "localhost" || !url.port ||
      url.username || url.password || url.search || url.hash || url.pathname !== "/oauth/callback") {
    throw new Error("SEZNAM_REDIRECT_URI must be http://localhost:<port>/oauth/callback for the local server.");
  }
  return {
    clientId,
    redirectUri,
    loginMode: z.enum(["browser", "manual"]).parse(env.SEZNAM_LOGIN_MODE ?? "browser"),
    draftsFolder: env.SEZNAM_DRAFTS_FOLDER || undefined,
    sentFolder: env.SEZNAM_SENT_FOLDER || undefined,
    sentCopyMode: z.enum(["append", "server"]).parse(env.SEZNAM_SENT_COPY_MODE ?? "append"),
  };
}
