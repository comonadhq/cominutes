import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { err, ok, redactErrorMessage, type Result } from "@cominutes/core";
import type {
  CredentialStoreError,
  ExternalMcpCredentialStore,
  ExternalMcpOAuthTokenSet,
} from "./credentials";
import {
  canonicalizeResourceUrl,
  validateExternalMcpUrl,
  validateOAuthRedirectUri,
  type ExternalMcpEndpointError,
} from "./endpoints";
import { defaultMcpHttpTransport, type McpHttpTransport } from "./transport";
import { isPlainObject, readOptionalString } from "./types";

const DEFAULT_OAUTH_TIMEOUT_MS = 15_000;
const DEFAULT_OAUTH_MAX_RESPONSE_BYTES = 128 * 1024;
const DEFAULT_PENDING_SESSION_TTL_MS = 10 * 60 * 1_000;
const DEFAULT_EXPIRY_SKEW_MS = 30_000;

export type OAuthFetchFn = McpHttpTransport;

export type PkcePair = {
  readonly codeVerifier: string;
  readonly codeChallenge: string;
  readonly codeChallengeMethod: "S256";
};

export type ProtectedResourceMetadata = {
  readonly resource: string;
  readonly authorizationServers: readonly [string, ...string[]];
  readonly scopesSupported?: readonly string[] | undefined;
};

export type AuthorizationServerMetadata = {
  readonly issuer: string;
  readonly authorizationEndpoint: string;
  readonly tokenEndpoint: string;
  readonly codeChallengeMethodsSupported: readonly string[];
};

export type PendingOAuthSession = {
  readonly serverId: string;
  readonly clientId: string;
  readonly redirectUri: string;
  readonly resource: string;
  readonly state: string;
  readonly codeVerifier: string;
  readonly createdAtMs: number;
  readonly expiresAtMs: number;
};

export type CreateAuthorizationRequestInput = {
  readonly serverId: string;
  readonly clientId: string;
  readonly redirectUri: string;
  readonly resource: string;
  readonly authorizationEndpoint: string;
  readonly scopes?: readonly string[] | undefined;
  readonly nowMs?: number | undefined;
  readonly ttlMs?: number | undefined;
  readonly randomBytesFn?: ((size: number) => Uint8Array) | undefined;
};

export type AuthorizationRequestResult = {
  readonly authorizationUrl: string;
  readonly pendingSession: PendingOAuthSession;
};

export type OAuthCallbackParams = {
  readonly code?: string | undefined;
  readonly state?: string | undefined;
  readonly error?: string | undefined;
  readonly errorDescription?: string | undefined;
};

export type OAuthClientError =
  | ExternalMcpEndpointError
  | {
      readonly kind: "credential-store-error";
      readonly cause: CredentialStoreError;
    }
  | { readonly kind: "invalid-input"; readonly field: string }
  | { readonly kind: "oauth-discovery-failed"; readonly message: string }
  | { readonly kind: "oauth-issuer-mismatch"; readonly message: string }
  | { readonly kind: "oauth-pkce-unsupported"; readonly message: string }
  | { readonly kind: "oauth-state-mismatch" }
  | { readonly kind: "oauth-session-expired" }
  | { readonly kind: "oauth-authorization-denied"; readonly message: string }
  | { readonly kind: "oauth-token-exchange-failed"; readonly message: string }
  | { readonly kind: "oauth-refresh-failed"; readonly message: string }
  | { readonly kind: "oauth-resource-mismatch"; readonly serverId: string }
  | { readonly kind: "oauth-token-expired"; readonly serverId: string }
  | { readonly kind: "oauth-token-missing"; readonly serverId: string }
  | { readonly kind: "response-too-large"; readonly message: string }
  | { readonly kind: "request-aborted"; readonly message: string }
  | { readonly kind: "request-timeout"; readonly message: string };

function base64UrlEncode(bytes: Uint8Array): string {
  return Buffer.from(bytes)
    .toString("base64")
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll(/=+$/g, "");
}

function constantTimeStringEqual(left: string, right: string): boolean {
  const leftHash = createHash("sha256").update(left, "utf8").digest();
  const rightHash = createHash("sha256").update(right, "utf8").digest();
  return timingSafeEqual(leftHash, rightHash);
}

export function generatePkcePair(
  randomBytesFn: (size: number) => Uint8Array = (size) => randomBytes(size),
): PkcePair {
  const verifierBytes = randomBytesFn(32);
  const codeVerifier = base64UrlEncode(verifierBytes);
  const digest = createHash("sha256").update(codeVerifier, "ascii").digest();
  const codeChallenge = base64UrlEncode(digest);
  return {
    codeVerifier,
    codeChallenge,
    codeChallengeMethod: "S256",
  };
}

export function generateOAuthState(
  randomBytesFn: (size: number) => Uint8Array = (size) => randomBytes(size),
): string {
  return base64UrlEncode(randomBytesFn(32));
}

const RESOURCE_METADATA_PARAM_RE = /resource_metadata="([^"]+)"/i;

export function parseWwwAuthenticateResourceMetadata(
  headerValue: string | null | undefined,
): string | undefined {
  if (headerValue === null || headerValue === undefined) {
    return undefined;
  }
  const match = RESOURCE_METADATA_PARAM_RE.exec(headerValue);
  const candidate = match?.[1]?.trim();
  if (candidate === undefined || candidate.length === 0) {
    return undefined;
  }
  const valid = validateExternalMcpUrl(candidate);
  return valid.ok ? valid.value.toString() : undefined;
}

async function fetchBoundedJson(input: {
  readonly url: string;
  readonly method: "GET" | "POST";
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: string | undefined;
  readonly fetchFn: OAuthFetchFn;
  readonly timeoutMs: number;
  readonly maxResponseBytes: number;
  readonly signal?: AbortSignal | undefined;
}): Promise<
  Result<{ readonly status: number; readonly body: unknown }, OAuthClientError>
> {
  const responseRes = await input.fetchFn({
    url: input.url,
    method: input.method,
    headers: input.headers,
    body: input.body,
    timeoutMs: input.timeoutMs,
    maxResponseBytes: input.maxResponseBytes,
    signal: input.signal,
  });
  if (!responseRes.ok) {
    switch (responseRes.error.kind) {
      case "response-too-large":
        return err({
          kind: "response-too-large",
          message: responseRes.error.message,
        });
      case "request-timeout":
      case "request-aborted":
        return err({
          kind: "request-timeout",
          message: responseRes.error.message,
        });
      case "transport-error":
        return err({
          kind: "oauth-discovery-failed",
          message: responseRes.error.message,
        });
      default: {
        const exhaustive: never = responseRes.error;
        return exhaustive;
      }
    }
  }
  const text = responseRes.value.bodyText;
  if (text.trim().length === 0) {
    return ok({ status: responseRes.value.status, body: null });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return ok({ status: responseRes.value.status, body: null });
  }
  return ok({ status: responseRes.value.status, body: parsed });
}

export type OAuthDiscoveryOptions = {
  readonly fetchFn?: OAuthFetchFn | undefined;
  readonly timeoutMs?: number | undefined;
  readonly maxResponseBytes?: number | undefined;
  readonly resourceMetadataUrl?: string | undefined;
  readonly signal?: AbortSignal | undefined;
};

export async function discoverProtectedResourceMetadata(
  resourceUrl: string,
  options: OAuthDiscoveryOptions = {},
): Promise<Result<ProtectedResourceMetadata, OAuthClientError>> {
  const validatedResource = validateExternalMcpUrl(resourceUrl);
  if (!validatedResource.ok) return validatedResource;

  const expectedCanonicalResource = canonicalizeResourceUrl(
    validatedResource.value,
  );
  const fetchFn = options.fetchFn ?? defaultMcpHttpTransport;
  const timeoutMs = options.timeoutMs ?? DEFAULT_OAUTH_TIMEOUT_MS;
  const maxResponseBytes =
    options.maxResponseBytes ?? DEFAULT_OAUTH_MAX_RESPONSE_BYTES;

  const candidates: string[] = [];
  if (options.resourceMetadataUrl !== undefined) {
    const validatedMetaUrl = validateExternalMcpUrl(
      options.resourceMetadataUrl,
    );
    if (!validatedMetaUrl.ok) return validatedMetaUrl;
    candidates.push(validatedMetaUrl.value.toString());
  } else {
    const origin = validatedResource.value.origin;
    const rawPath = validatedResource.value.pathname;
    if (rawPath !== "/" && rawPath.length > 0) {
      const cleanPath = rawPath.replace(/\/+$/, "");
      candidates.push(
        `${origin}/.well-known/oauth-protected-resource${cleanPath}`,
      );
    }
    candidates.push(`${origin}/.well-known/oauth-protected-resource`);
  }

  for (const candidateUrl of candidates) {
    const fetched = await fetchBoundedJson({
      url: candidateUrl,
      method: "GET",
      headers: { accept: "application/json" },
      fetchFn,
      timeoutMs,
      maxResponseBytes,
      signal: options.signal,
    });
    if (!fetched.ok) return fetched;
    if (fetched.value.status === 404) {
      continue;
    }
    if (fetched.value.status < 200 || fetched.value.status >= 300) {
      return err({
        kind: "oauth-discovery-failed",
        message: `Protected resource metadata returned HTTP ${fetched.value.status}`,
      });
    }
    const payload = fetched.value.body;
    if (!isPlainObject(payload)) {
      return err({
        kind: "oauth-discovery-failed",
        message: "Protected resource metadata must be a JSON object",
      });
    }
    const reportedResourceRaw = readOptionalString(payload, "resource");
    if (reportedResourceRaw === undefined) {
      return err({
        kind: "oauth-discovery-failed",
        message: "Protected resource metadata missing resource field",
      });
    }
    const validatedReported = validateExternalMcpUrl(reportedResourceRaw);
    if (!validatedReported.ok) return validatedReported;
    const reportedCanonical = canonicalizeResourceUrl(validatedReported.value);
    if (reportedCanonical !== expectedCanonicalResource) {
      return err({
        kind: "oauth-discovery-failed",
        message: "Protected resource metadata resource does not match server",
      });
    }

    const rawAuthServers = payload["authorization_servers"];
    if (!Array.isArray(rawAuthServers) || rawAuthServers.length === 0) {
      return err({
        kind: "oauth-discovery-failed",
        message: "Protected resource metadata missing authorization_servers",
      });
    }
    const authServers: string[] = [];
    for (const item of rawAuthServers) {
      if (typeof item !== "string") {
        return err({
          kind: "oauth-discovery-failed",
          message: "authorization_servers entry must be a string",
        });
      }
      const validServer = validateExternalMcpUrl(item);
      if (!validServer.ok) return validServer;
      authServers.push(item);
    }
    const firstAuthServer = authServers[0];
    if (firstAuthServer === undefined) {
      return err({
        kind: "oauth-discovery-failed",
        message: "authorization_servers must not be empty",
      });
    }

    const rawScopes = payload["scopes_supported"];
    let scopesSupported: string[] | undefined;
    if (Array.isArray(rawScopes)) {
      scopesSupported = [];
      for (const s of rawScopes) {
        if (typeof s === "string" && s.trim().length > 0) {
          scopesSupported.push(s.trim());
        }
      }
    }

    return ok({
      resource: reportedCanonical,
      authorizationServers: [firstAuthServer, ...authServers.slice(1)],
      scopesSupported,
    });
  }

  return err({
    kind: "oauth-discovery-failed",
    message: "Protected resource metadata endpoint not found",
  });
}

export async function discoverAuthorizationServerMetadata(
  issuerUrl: string,
  options: Omit<OAuthDiscoveryOptions, "resourceMetadataUrl"> = {},
): Promise<Result<AuthorizationServerMetadata, OAuthClientError>> {
  const validatedIssuer = validateExternalMcpUrl(issuerUrl);
  if (!validatedIssuer.ok) return validatedIssuer;

  const pathSuffix =
    validatedIssuer.value.pathname === "/"
      ? ""
      : validatedIssuer.value.pathname.replace(/\/+$/, "");
  const metadataUrl = `${validatedIssuer.value.origin}/.well-known/oauth-authorization-server${pathSuffix}`;

  const fetched = await fetchBoundedJson({
    url: metadataUrl,
    method: "GET",
    headers: { accept: "application/json" },
    fetchFn: options.fetchFn ?? defaultMcpHttpTransport,
    timeoutMs: options.timeoutMs ?? DEFAULT_OAUTH_TIMEOUT_MS,
    maxResponseBytes:
      options.maxResponseBytes ?? DEFAULT_OAUTH_MAX_RESPONSE_BYTES,
    signal: options.signal,
  });
  if (!fetched.ok) return fetched;
  if (fetched.value.status < 200 || fetched.value.status >= 300) {
    return err({
      kind: "oauth-discovery-failed",
      message: `Authorization server metadata returned HTTP ${fetched.value.status}`,
    });
  }
  const payload = fetched.value.body;
  if (!isPlainObject(payload)) {
    return err({
      kind: "oauth-discovery-failed",
      message: "Authorization server metadata must be a JSON object",
    });
  }
  const rawIssuer = readOptionalString(payload, "issuer");
  if (rawIssuer === undefined) {
    return err({
      kind: "oauth-discovery-failed",
      message: "Authorization server metadata missing issuer",
    });
  }
  const validatedReportedIssuer = validateExternalMcpUrl(rawIssuer);
  if (!validatedReportedIssuer.ok) return validatedReportedIssuer;
  if (rawIssuer !== issuerUrl) {
    return err({
      kind: "oauth-issuer-mismatch",
      message: "Authorization server metadata issuer mismatch",
    });
  }

  const rawAuthEndpoint = readOptionalString(payload, "authorization_endpoint");
  const rawTokenEndpoint = readOptionalString(payload, "token_endpoint");
  if (rawAuthEndpoint === undefined || rawTokenEndpoint === undefined) {
    return err({
      kind: "oauth-discovery-failed",
      message: "Authorization server metadata missing required endpoints",
    });
  }
  const validAuthEndpoint = validateExternalMcpUrl(rawAuthEndpoint);
  if (!validAuthEndpoint.ok) return validAuthEndpoint;
  const validTokenEndpoint = validateExternalMcpUrl(rawTokenEndpoint);
  if (!validTokenEndpoint.ok) return validTokenEndpoint;

  const rawMethods = payload["code_challenge_methods_supported"];
  if (
    !Array.isArray(rawMethods) ||
    !rawMethods.includes("S256") ||
    !rawMethods.every(
      (method: unknown): method is string => typeof method === "string",
    )
  ) {
    return err({
      kind: "oauth-pkce-unsupported",
      message: "Authorization server must advertise PKCE S256 support",
    });
  }
  const codeChallengeMethodsSupported: readonly string[] = rawMethods;

  return ok({
    issuer: rawIssuer,
    authorizationEndpoint: validAuthEndpoint.value.toString(),
    tokenEndpoint: validTokenEndpoint.value.toString(),
    codeChallengeMethodsSupported,
  });
}

export function createAuthorizationRequest(
  input: CreateAuthorizationRequestInput,
): Result<AuthorizationRequestResult, OAuthClientError> {
  const serverId = input.serverId.trim();
  if (serverId.length === 0) {
    return err({ kind: "invalid-input", field: "serverId" });
  }
  const clientId = input.clientId.trim();
  if (clientId.length === 0) {
    return err({ kind: "invalid-input", field: "clientId" });
  }
  const validAuthEndpoint = validateExternalMcpUrl(input.authorizationEndpoint);
  if (!validAuthEndpoint.ok) return validAuthEndpoint;

  const validRedirect = validateOAuthRedirectUri(input.redirectUri);
  if (!validRedirect.ok) return validRedirect;

  const validResource = validateExternalMcpUrl(input.resource);
  if (!validResource.ok) return validResource;

  const canonicalResource = canonicalizeResourceUrl(validResource.value);
  const pkce = generatePkcePair(input.randomBytesFn);
  const state = generateOAuthState(input.randomBytesFn);
  const createdAtMs = input.nowMs ?? Date.now();
  const ttlMs = Math.max(1_000, input.ttlMs ?? DEFAULT_PENDING_SESSION_TTL_MS);

  const authUrl = new URL(validAuthEndpoint.value.toString());
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("client_id", clientId);
  authUrl.searchParams.set("redirect_uri", validRedirect.value);
  authUrl.searchParams.set("code_challenge", pkce.codeChallenge);
  authUrl.searchParams.set("code_challenge_method", pkce.codeChallengeMethod);
  authUrl.searchParams.set("state", state);
  authUrl.searchParams.set("resource", canonicalResource);

  if (input.scopes !== undefined && input.scopes.length > 0) {
    const scopeStr = input.scopes
      .map((s) => s.trim())
      .filter((s) => s.length > 0)
      .join(" ");
    if (scopeStr.length > 0) {
      authUrl.searchParams.set("scope", scopeStr);
    }
  }

  return ok({
    authorizationUrl: authUrl.toString(),
    pendingSession: {
      serverId,
      clientId,
      redirectUri: validRedirect.value,
      resource: canonicalResource,
      state,
      codeVerifier: pkce.codeVerifier,
      createdAtMs,
      expiresAtMs: createdAtMs + ttlMs,
    },
  });
}

function parseTokenResponse(
  raw: unknown,
  nowMs: number,
  resource: string,
  fallbackRefreshToken?: string,
): Result<ExternalMcpOAuthTokenSet, OAuthClientError> {
  if (!isPlainObject(raw)) {
    return err({
      kind: "oauth-token-exchange-failed",
      message: "OAuth token response must be a JSON object",
    });
  }
  const accessToken = readOptionalString(raw, "access_token")?.trim();
  if (accessToken === undefined || accessToken.length === 0) {
    return err({
      kind: "oauth-token-exchange-failed",
      message: "OAuth token response missing access_token",
    });
  }
  const tokenTypeRaw = readOptionalString(raw, "token_type") ?? "Bearer";
  if (tokenTypeRaw.toLowerCase() !== "bearer") {
    return err({
      kind: "oauth-token-exchange-failed",
      message: "OAuth token response returned unsupported token_type",
    });
  }
  const rotatedRefresh = readOptionalString(raw, "refresh_token")?.trim();
  const refreshToken =
    rotatedRefresh !== undefined && rotatedRefresh.length > 0
      ? rotatedRefresh
      : fallbackRefreshToken;

  let expiresAtMs: number | undefined;
  const rawExpiresIn = raw["expires_in"];
  if (rawExpiresIn !== undefined) {
    if (typeof rawExpiresIn !== "number" || rawExpiresIn < 0) {
      return err({
        kind: "oauth-token-exchange-failed",
        message: "OAuth token response contains an invalid expires_in",
      });
    }
    expiresAtMs = nowMs + Math.floor(rawExpiresIn * 1_000);
    if (!Number.isFinite(expiresAtMs)) {
      return err({
        kind: "oauth-token-exchange-failed",
        message: "OAuth token expiry must be finite",
      });
    }
  }
  const scope = readOptionalString(raw, "scope")?.trim();

  return ok({
    accessToken,
    tokenType: "Bearer",
    refreshToken,
    expiresAtMs,
    scope: scope !== undefined && scope.length > 0 ? scope : undefined,
    resource,
  });
}

export type OAuth21ClientOptions = {
  readonly credentialStore: ExternalMcpCredentialStore;
  readonly fetchFn?: OAuthFetchFn | undefined;
  readonly nowMs?: (() => number) | undefined;
  readonly timeoutMs?: number | undefined;
  readonly maxResponseBytes?: number | undefined;
  readonly expirySkewMs?: number | undefined;
};

export type ExchangeAuthorizationCodeInput = {
  readonly pendingSession: PendingOAuthSession;
  readonly tokenEndpoint: string;
  readonly callback: OAuthCallbackParams;
  readonly signal?: AbortSignal | undefined;
};

export type RefreshAccessTokenInput = {
  readonly serverId: string;
  readonly clientId: string;
  readonly tokenEndpoint: string;
  readonly resource: string;
  readonly failedAccessToken?: string | undefined;
  readonly signal?: AbortSignal | undefined;
};

export interface OAuth21Client {
  readonly exchangeAuthorizationCode: (
    input: ExchangeAuthorizationCodeInput,
  ) => Promise<Result<ExternalMcpOAuthTokenSet, OAuthClientError>>;
  readonly refreshAccessToken: (
    input: RefreshAccessTokenInput,
  ) => Promise<Result<ExternalMcpOAuthTokenSet, OAuthClientError>>;
  readonly getValidAccessToken: (
    input: RefreshAccessTokenInput,
  ) => Promise<Result<ExternalMcpOAuthTokenSet, OAuthClientError>>;
}

export function createOAuth21Client(
  options: OAuth21ClientOptions,
): OAuth21Client {
  const fetchFn = options.fetchFn ?? defaultMcpHttpTransport;
  const nowMs = options.nowMs ?? (() => Date.now());
  const timeoutMs = options.timeoutMs ?? DEFAULT_OAUTH_TIMEOUT_MS;
  const maxResponseBytes =
    options.maxResponseBytes ?? DEFAULT_OAUTH_MAX_RESPONSE_BYTES;
  const expirySkewMs = Math.max(
    0,
    options.expirySkewMs ?? DEFAULT_EXPIRY_SKEW_MS,
  );

  type RefreshResult = Result<ExternalMcpOAuthTokenSet, OAuthClientError>;
  type RefreshFlight = {
    readonly controller: AbortController;
    readonly result: Promise<RefreshResult>;
    waiters: number;
  };
  const inFlightRefreshes = new Map<string, RefreshFlight>();
  const aborted = () =>
    err<OAuthClientError>({
      kind: "request-aborted",
      message: "OAuth token request aborted",
    });
  const consumedStates = new Map<string, number>();

  function refreshKey(input: RefreshAccessTokenInput): string {
    return JSON.stringify([
      input.serverId.trim(),
      input.resource,
      input.clientId,
      input.tokenEndpoint,
    ]);
  }

  function validAt(token: ExternalMcpOAuthTokenSet, timeMs: number): boolean {
    return (
      token.expiresAtMs === undefined ||
      (Number.isFinite(token.expiresAtMs) && token.expiresAtMs > timeMs)
    );
  }

  async function boundToken(
    serverId: string,
    resource: string,
  ): Promise<Result<ExternalMcpOAuthTokenSet, OAuthClientError>> {
    const url = validateExternalMcpUrl(resource);
    if (!url.ok) return url;
    const stored = await options.credentialStore.getToken(serverId);
    if (!stored.ok)
      return err({ kind: "credential-store-error", cause: stored.error });
    if (stored.value === undefined)
      return err({ kind: "oauth-token-missing", serverId });
    if (stored.value.resource !== canonicalizeResourceUrl(url.value))
      return err({ kind: "oauth-resource-mismatch", serverId });
    return ok(stored.value);
  }

  async function runRefreshOnce(
    input: RefreshAccessTokenInput,
  ): Promise<Result<ExternalMcpOAuthTokenSet, OAuthClientError>> {
    const validTokenEndpoint = validateExternalMcpUrl(input.tokenEndpoint);
    if (!validTokenEndpoint.ok) return validTokenEndpoint;
    const validResource = validateExternalMcpUrl(input.resource);
    if (!validResource.ok) return validResource;
    const canonicalResource = canonicalizeResourceUrl(validResource.value);

    const existingRes = await boundToken(input.serverId, canonicalResource);
    if (!existingRes.ok) return existingRes;
    const existing = existingRes.value;
    if (
      validAt(existing, nowMs() + expirySkewMs) &&
      input.failedAccessToken !== undefined &&
      existing.accessToken !== input.failedAccessToken
    ) {
      return ok(existing);
    }
    if (
      existing.refreshToken === undefined ||
      existing.refreshToken.trim().length === 0
    ) {
      return err({
        kind: "oauth-refresh-failed",
        message: "No refresh token available in credential store",
      });
    }

    const bodyParams = new URLSearchParams();
    bodyParams.set("grant_type", "refresh_token");
    bodyParams.set("refresh_token", existing.refreshToken);
    bodyParams.set("client_id", input.clientId);
    bodyParams.set("resource", canonicalResource);

    const fetched = await fetchBoundedJson({
      url: validTokenEndpoint.value.toString(),
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
      },
      body: bodyParams.toString(),
      fetchFn,
      timeoutMs,
      maxResponseBytes,
      signal: input.signal,
    });
    if (!fetched.ok) return fetched;
    if (fetched.value.status < 200 || fetched.value.status >= 300) {
      return err({
        kind: "oauth-refresh-failed",
        message: `OAuth token refresh returned HTTP ${fetched.value.status}`,
      });
    }

    const issuedAtMs = nowMs();
    const parsed = parseTokenResponse(
      fetched.value.body,
      issuedAtMs,
      canonicalResource,
      existing.refreshToken,
    );
    if (!parsed.ok) {
      return err({
        kind: "oauth-refresh-failed",
        message: redactErrorMessage(
          parsed.error.kind === "oauth-token-exchange-failed"
            ? parsed.error.message
            : "OAuth refresh response invalid",
        ),
      });
    }

    if (!validAt(parsed.value, issuedAtMs))
      return err({ kind: "oauth-token-expired", serverId: input.serverId });
    const stored = await options.credentialStore.setToken(
      input.serverId,
      parsed.value,
    );
    if (!stored.ok) {
      return err({ kind: "credential-store-error", cause: stored.error });
    }
    if (!validAt(parsed.value, nowMs()))
      return err({ kind: "oauth-token-expired", serverId: input.serverId });
    return ok(parsed.value);
  }

  return {
    async exchangeAuthorizationCode(input) {
      const returnedState = input.callback.state;
      if (
        returnedState === undefined ||
        returnedState.length === 0 ||
        consumedStates.has(input.pendingSession.state) ||
        !constantTimeStringEqual(returnedState, input.pendingSession.state)
      ) {
        return err({ kind: "oauth-state-mismatch" });
      }

      const now = nowMs();
      if (now >= input.pendingSession.expiresAtMs) {
        return err({ kind: "oauth-session-expired" });
      }

      for (const [state, expiresAtMs] of consumedStates) {
        if (expiresAtMs <= now) consumedStates.delete(state);
      }
      consumedStates.set(returnedState, input.pendingSession.expiresAtMs);

      if (
        input.callback.error !== undefined &&
        input.callback.error.length > 0
      ) {
        const desc = input.callback.errorDescription ?? input.callback.error;
        return err({
          kind: "oauth-authorization-denied",
          message: redactErrorMessage(`OAuth authorization denied: ${desc}`),
        });
      }

      const code = input.callback.code?.trim();
      if (code === undefined || code.length === 0) {
        return err({
          kind: "oauth-token-exchange-failed",
          message: "OAuth callback missing authorization code",
        });
      }

      const validTokenEndpoint = validateExternalMcpUrl(input.tokenEndpoint);
      if (!validTokenEndpoint.ok) return validTokenEndpoint;
      const validResource = validateExternalMcpUrl(
        input.pendingSession.resource,
      );
      if (!validResource.ok) return validResource;
      const canonicalResource = canonicalizeResourceUrl(validResource.value);

      const bodyParams = new URLSearchParams();
      bodyParams.set("grant_type", "authorization_code");
      bodyParams.set("code", code);
      bodyParams.set("redirect_uri", input.pendingSession.redirectUri);
      bodyParams.set("client_id", input.pendingSession.clientId);
      bodyParams.set("code_verifier", input.pendingSession.codeVerifier);
      bodyParams.set("resource", canonicalResource);

      const fetched = await fetchBoundedJson({
        url: validTokenEndpoint.value.toString(),
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          accept: "application/json",
        },
        body: bodyParams.toString(),
        fetchFn,
        timeoutMs,
        maxResponseBytes,
        signal: input.signal,
      });
      if (!fetched.ok) return fetched;
      if (fetched.value.status < 200 || fetched.value.status >= 300) {
        return err({
          kind: "oauth-token-exchange-failed",
          message: `OAuth token endpoint returned HTTP ${fetched.value.status}`,
        });
      }

      const parsed = parseTokenResponse(
        fetched.value.body,
        nowMs(),
        canonicalResource,
      );
      if (!parsed.ok) return parsed;

      const stored = await options.credentialStore.setToken(
        input.pendingSession.serverId,
        parsed.value,
      );
      if (!stored.ok) {
        return err({ kind: "credential-store-error", cause: stored.error });
      }
      return ok(parsed.value);
    },

    async refreshAccessToken(input) {
      const key = refreshKey(input);
      if (input.serverId.trim().length === 0) {
        return err({ kind: "invalid-input", field: "serverId" });
      }
      const { signal } = input;
      if (signal?.aborted) return aborted();

      let flight = inFlightRefreshes.get(key);
      if (flight === undefined) {
        const controller = new AbortController();
        const result = runRefreshOnce({
          ...input,
          signal: controller.signal,
        }).finally(() => {
          if (inFlightRefreshes.get(key)?.controller === controller)
            inFlightRefreshes.delete(key);
        });
        flight = { controller, result, waiters: 0 };
        inFlightRefreshes.set(key, flight);
      }

      flight.waiters++;
      const cancelled = Promise.withResolvers<RefreshResult>();
      const onAbort = () => cancelled.resolve(aborted());
      try {
        if (signal === undefined) return await flight.result;
        signal.addEventListener("abort", onAbort, { once: true });
        const result = await Promise.race([flight.result, cancelled.promise]);
        return signal.aborted ? aborted() : result;
      } finally {
        signal?.removeEventListener("abort", onAbort);
        flight.waiters--;
        if (flight.waiters === 0 && inFlightRefreshes.get(key) === flight) {
          inFlightRefreshes.delete(key);
          flight.controller.abort();
        }
      }
    },

    async getValidAccessToken(input) {
      if (input.signal?.aborted) return aborted();
      if (!inFlightRefreshes.has(refreshKey(input))) {
        const stored = await boundToken(input.serverId, input.resource);
        if (input.signal?.aborted) return aborted();
        if (!stored.ok || validAt(stored.value, nowMs() + expirySkewMs))
          return stored;
        if (!stored.value.refreshToken?.trim())
          return err({ kind: "oauth-token-expired", serverId: input.serverId });
      }
      const refreshed = await this.refreshAccessToken(input);
      if (input.signal?.aborted) return aborted();
      if (refreshed.ok && validAt(refreshed.value, nowMs())) return refreshed;
      return err({ kind: "oauth-token-expired", serverId: input.serverId });
    },
  };
}
