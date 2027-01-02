export const REDACTED_SECRET_VALUE = "[REDACTED]" as const;

const MAX_REDACTED_ERROR_CHARS = 512;
const MAX_REDACTION_DEPTH = 10;

const SENSITIVE_KEY_RE =
  /^(?:authorization|proxy[-_]?authorization|access[-_]?token|refresh[-_]?token|id[-_]?token|bearer[-_]?token|client[-_]?secret|code[-_]?verifier|oauth[-_]?code|authorization[-_]?code|code|api[-_]?key|secret|password|token|private[-_]?key|cookie|set[-_]?cookie)$/i;

const AUTH_HEADER_RE =
  /(\b(?:proxy-)?authorization\s*[:=]\s*(?:bearer|basic|digest|token)\s+)(?!\[REDACTED\](?:$|[\s,;'"`&]))([^\s,;'"`&]+)/gi;

const BEARER_TOKEN_RE = /(\bbearer\s+)([A-Za-z0-9\-._~+/=]{4,})/gi;

const CREDENTIAL_URL_RE = /\b([a-z][a-z0-9+.-]*:\/\/)([^/\s@]+)@/gi;

const URL_QUERY_SECRET_RE =
  /([?&#](?:code|oauth[-_]?code|authorization[-_]?code|token|access[-_]?token|refresh[-_]?token|id[-_]?token|client[-_]?secret|code[-_]?verifier|api[-_]?key|apikey|key|secret|password|authorization|sig|signature)=)[^&#\s"'<>]+/gi;

const KV_SECRET_RE =
  /(\b(?:oauth_code|oauthCode|access_token|refresh_token|id_token|client_secret|code_verifier|authorization_code|api_key|apiKey|apikey|clientSecret|codeVerifier|accessToken|refreshToken|idToken|password|code|token|secret)\s*[:=]\s*["']?)(?!\[REDACTED\](?:$|[\s&#;,'"`<>}\])]))([^\s&#;,'"`}\])]+)/gi;

const JSON_SECRET_RE =
  /("(?:authorization|proxy-authorization|access_token|refresh_token|id_token|client_secret|code_verifier|api_key|apiKey|clientSecret|codeVerifier|accessToken|refreshToken|idToken|password|code|token|secret)"\s*:\s*")([^"]*)(")/gi;

export function redactSecrets(input: string): string {
  return input
    .replaceAll(CREDENTIAL_URL_RE, `$1${REDACTED_SECRET_VALUE}@`)
    .replaceAll(AUTH_HEADER_RE, `$1${REDACTED_SECRET_VALUE}`)
    .replaceAll(BEARER_TOKEN_RE, `$1${REDACTED_SECRET_VALUE}`)
    .replaceAll(URL_QUERY_SECRET_RE, `$1${REDACTED_SECRET_VALUE}`)
    .replaceAll(JSON_SECRET_RE, `$1${REDACTED_SECRET_VALUE}$3`)
    .replaceAll(KV_SECRET_RE, `$1${REDACTED_SECRET_VALUE}`);
}

export function redactErrorMessage(message: string): string {
  const scrubbed = redactSecrets(message).trim();
  if (scrubbed.length <= MAX_REDACTED_ERROR_CHARS) {
    return scrubbed;
  }
  return `${scrubbed.slice(0, MAX_REDACTED_ERROR_CHARS)}...`;
}

function redactValueInternal(
  value: unknown,
  seen: Set<object>,
  depth: number,
): unknown {
  if (depth > MAX_REDACTION_DEPTH) {
    return REDACTED_SECRET_VALUE;
  }
  if (typeof value === "string") {
    return redactSecrets(value);
  }
  if (
    value === null ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  ) {
    return value;
  }
  if (typeof value !== "object") {
    return String(value);
  }
  if (seen.has(value)) {
    return "[CIRCULAR]";
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => redactValueInternal(item, seen, depth + 1));
    }
    const out: Record<string, unknown> = Object.create(null);
    for (const [key, entry] of Object.entries(value)) {
      if (entry === undefined) continue;
      if (SENSITIVE_KEY_RE.test(key)) {
        out[key] = REDACTED_SECRET_VALUE;
      } else {
        out[key] = redactValueInternal(entry, seen, depth + 1);
      }
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

export function redactAuditValue(value: unknown): unknown {
  return redactValueInternal(value, new Set<object>(), 0);
}
