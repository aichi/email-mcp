/** Only deliberately public errors are returned to the model. */
export class PublicError extends Error {}

/** Classify runtime errors without exposing provider responses, credentials, or mail data. */
export function mailFailureCode(error: unknown): string {
  if (!error || typeof error !== "object") return "UNKNOWN";
  const message = "message" in error && typeof error.message === "string" ? error.message : "";
  if (message.includes("proxy request failed")) return "TCP_PROXY_CONNECT_FAILED";
  if (/different request|I\/O.*context|outside.*request/i.test(message)) return "WORKERS_IO_CONTEXT";
  if (/not implemented|not supported|unsupported/i.test(message)) return "RUNTIME_UNSUPPORTED";
  const code = "code" in error ? error.code : undefined;
  const known = ["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "ETIMEOUT", "EPIPE", "EHOSTUNREACH", "ENOTFOUND", "EAI_AGAIN", "CONNECT_TIMEOUT", "GREETING_TIMEOUT", "UPGRADE_TIMEOUT", "ETLS", "EAUTH", "NoConnection", "ConnectionNotAvailable", "CommandFailed", "LiteralTooLarge", "LineTooLarge", "ResponseTooLarge", "ResponseProcessingFailed", "UnexpectedTag", "InvalidResponse", "ETHROTTLE", "LockTimeout", "ParserError", "ParserErrorExchange", "MAX_IMAP_NESTING_REACHED", "ERR_STREAM_PREMATURE_CLOSE", "ERR_STREAM_DESTROYED", "ERR_INVALID_ARG_TYPE", "ERR_INVALID_STATE", "ERR_METHOD_NOT_IMPLEMENTED", "ERR_SOCKET_CLOSED"];
  if (typeof code === "string" && known.includes(code)) return code;
  if (typeof code === "string" && /^ParserError(?:[1-9]|[12][0-9]|3[0-4])$/.test(code)) return code;
  if (/socket timeout/i.test(message)) return "ETIMEOUT";
  if (/connection.*closed|closed.*connection/i.test(message)) return "CONNECTION_CLOSED";
  if (error instanceof TypeError) return "TYPE_ERROR";
  if (error instanceof RangeError) return "RANGE_ERROR";
  return "UNKNOWN";
}

/** Bounded error chain: only static categories, never error messages or server text. */
export function mailFailureChain(error: unknown): string {
  const codes: string[] = [];
  let current = error;
  for (let depth = 0; depth < 3 && current && typeof current === "object"; depth++) {
    codes.push(mailFailureCode(current));
    current = "_err" in current ? current._err : "cause" in current ? current.cause : undefined;
  }
  return codes.join("/") || "UNKNOWN";
}

export function publicError(error: unknown): string {
  if (error instanceof PublicError) return error.message;
  const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
  if (code === "EAUTH") {
    return "Seznam rejected SMTP OAuth authentication. Verify that the email scope grants SMTP access for this application. No password fallback is configured.";
  }
  return "The mail operation failed. Check network access and Seznam authorization. For a failed send, check Sent/the recipient before retrying: delivery may be uncertain.";
}
