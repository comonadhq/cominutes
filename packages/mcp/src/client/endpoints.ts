import { err, ok, type Result } from "@cominutes/core";

export type ExternalMcpEndpointError = {
  readonly kind: "invalid-endpoint";
  readonly reason:
    | "malformed-url"
    | "unsupported-protocol"
    | "embedded-credentials"
    | "url-fragment-forbidden"
    | "insecure-remote-protocol";
};

export function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase();
  return (
    normalized === "localhost" ||
    normalized === "127.0.0.1" ||
    normalized === "::1" ||
    normalized === "[::1]"
  );
}

export function validateExternalMcpUrl(
  rawUrl: string,
): Result<URL, ExternalMcpEndpointError> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return err({ kind: "invalid-endpoint", reason: "malformed-url" });
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return err({ kind: "invalid-endpoint", reason: "unsupported-protocol" });
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    return err({ kind: "invalid-endpoint", reason: "embedded-credentials" });
  }
  if (parsed.hash.length > 0) {
    return err({ kind: "invalid-endpoint", reason: "url-fragment-forbidden" });
  }
  if (parsed.protocol === "http:" && !isLoopbackHostname(parsed.hostname)) {
    return err({
      kind: "invalid-endpoint",
      reason: "insecure-remote-protocol",
    });
  }
  return ok(parsed);
}

export function validateOAuthRedirectUri(
  rawUrl: string,
): Result<string, ExternalMcpEndpointError> {
  const parsed = validateExternalMcpUrl(rawUrl);
  if (!parsed.ok) return parsed;
  return ok(parsed.value.toString());
}

export function canonicalizeResourceUrl(url: URL): string {
  const trimmedPath =
    url.pathname.length > 1 && url.pathname.endsWith("/")
      ? url.pathname.replace(/\/+$/, "")
      : url.pathname;
  const pathPart = trimmedPath === "/" ? "" : trimmedPath;
  return `${url.origin}${pathPart}${url.search}`;
}
