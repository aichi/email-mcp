import { createHash, timingSafeEqual } from "node:crypto";

/** Match the OAuth provider's browser-bound consent transaction, not just any cookie. */
export function validConsentPost(headers: Headers, handle: string, origin: string): boolean {
  const suppliedOrigin = headers.get("Origin");
  // Some embedded/privacy-preserving browsers omit Origin or send an opaque origin.
  // In those cases the per-transaction cookie remains mandatory.
  if (suppliedOrigin && suppliedOrigin !== "null" && suppliedOrigin !== origin) return false;
  if (headers.get("Sec-Fetch-Site") === "cross-site") return false;
  if (!handle || handle.length > 512) return false;
  const hash = createHash("sha256").update(handle).digest("hex");
  const name = `__Host-oauth-consent-${hash.slice(0, 16)}`;
  const cookies = (headers.get("Cookie") ?? "").split(";");
  const values = cookies.flatMap((part) => {
    const separator = part.indexOf("=");
    return separator >= 0 && part.slice(0, separator).trim() === name ? [part.slice(separator + 1).trim()] : [];
  });
  if (values.length !== 1 || values[0]!.length !== hash.length) return false;
  return timingSafeEqual(Buffer.from(hash), Buffer.from(values[0]!));
}
