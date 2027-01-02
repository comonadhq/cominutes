import { err, ok, type Result } from "@cominutes/core";

export type EndpointValidationError = {
  readonly kind: "invalid-endpoint";
  readonly reason:
    | "malformed-url"
    | "unsupported-protocol"
    | "embedded-credentials"
    | "non-loopback-host"
    | "insecure-cloud-protocol";
};

function isLoopbackHost(hostname: string): boolean {
  const normalized = hostname.toLowerCase();
  return (
    normalized === "127.0.0.1" ||
    normalized === "localhost" ||
    normalized === "::1" ||
    normalized === "[::1]"
  );
}

export function validateLocalEndpoint(
  rawUrl: string,
): Result<string, EndpointValidationError> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return err({ kind: "invalid-endpoint", reason: "malformed-url" });
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return err({ kind: "invalid-endpoint", reason: "unsupported-protocol" });
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    return err({ kind: "invalid-endpoint", reason: "embedded-credentials" });
  }
  if (!isLoopbackHost(parsed.hostname)) {
    return err({ kind: "invalid-endpoint", reason: "non-loopback-host" });
  }
  return ok(parsed.toString().replace(/\/+$/, ""));
}

export function validateCloudEndpoint(
  rawUrl: string,
): Result<string, EndpointValidationError> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return err({ kind: "invalid-endpoint", reason: "malformed-url" });
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    return err({ kind: "invalid-endpoint", reason: "embedded-credentials" });
  }
  if (parsed.protocol !== "https:") {
    return err({
      kind: "invalid-endpoint",
      reason: "insecure-cloud-protocol",
    });
  }
  return ok(parsed.toString().replace(/\/+$/, ""));
}
