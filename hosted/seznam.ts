import { z } from "zod";
import { PublicError } from "../src/errors.js";

export class ReconnectRequired extends PublicError {}
export class TokenServiceUnavailable extends PublicError {
  constructor() { super("Seznam's token service is temporarily unavailable. Try again later."); }
}

export const tokenSchema = z.object({ access_token: z.string().min(1), refresh_token: z.string().optional(),
  expires_in: z.number().positive(), scopes: z.array(z.string()).optional() });
export async function token(body: Record<string, string>) {
  let response: Response;
  try {
    response = await fetch("https://login.seznam.cz/api/v1/oauth/token", {
      method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(body), signal: AbortSignal.timeout(15_000),
    });
  } catch { throw new TokenServiceUnavailable(); }
  if (response.status === 429 || response.status >= 500) throw new TokenServiceUnavailable();
  if (!response.ok) {
    const failure = await response.json().catch(() => ({})) as { error?: string };
    if (failure?.error === "invalid_grant") throw new ReconnectRequired("Seznam authorization expired or was revoked. Reconnect your account.");
    throw new PublicError("Seznam token request failed. Try again later.");
  }
  const parsed = tokenSchema.safeParse(await response.json().catch(() => null));
  if (!parsed.success) throw new TokenServiceUnavailable();
  return parsed.data;
}
