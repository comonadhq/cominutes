import type { Result } from "@cominutes/core";

export interface MobileSecureCredentialStore {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  deleteItem(key: string): Promise<void>;
}

export function createMemoryCredentialStore(): MobileSecureCredentialStore {
  const entries = new Map<string, string>();
  return {
    async getItem(key) {
      return entries.get(key) ?? null;
    },
    async setItem(key, value) {
      entries.set(key, value);
    },
    async deleteItem(key) {
      entries.delete(key);
    },
  };
}

export type HubInvitation = {
  readonly hubUrl: string;
  readonly hubPublicKeyHex: string;
  readonly pairingCode: string;
  readonly expiresAtMs: number;
};

export function isPairingCode(value: unknown): value is string {
  return typeof value === "string" && /^[a-z\d]{6,12}$/i.test(value);
}

function validHubUrl(value: unknown): value is string {
  if (typeof value !== "string" || /[\s\\#]/u.test(value)) return false;
  const authority = /^https?:\/\/([^/?]+)/i.exec(value)?.[1];
  if (!authority || authority.includes("@")) return false;
  try {
    const url = new URL(value);
    return (
      Boolean(url.hostname) &&
      !url.username &&
      !url.password &&
      (url.protocol === "https:" ||
        (url.protocol === "http:" &&
          /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(authority)))
    );
  } catch {
    return false;
  }
}

type PairingIssue =
  "Invalid invitation" | "Invitation expired" | "Pairing failed";

export function parseHubPairingQrPayload(
  raw: unknown,
  nowMs: number,
): Result<HubInvitation, PairingIssue> {
  const invalid = { ok: false, error: "Invalid invitation" } satisfies Result<
    never,
    PairingIssue
  >;
  let value: unknown;
  try {
    value = typeof raw === "string" ? JSON.parse(raw) : raw;
  } catch {
    return invalid;
  }
  if (
    typeof value !== "object" ||
    value === null ||
    !("hubUrl" in value) ||
    !validHubUrl(value.hubUrl) ||
    !("hubPublicKeyHex" in value) ||
    typeof value.hubPublicKeyHex !== "string" ||
    !/^[a-f\d]{64}$/i.test(value.hubPublicKeyHex) ||
    !("pairingCode" in value) ||
    !isPairingCode(value.pairingCode) ||
    !("expiresAtMs" in value) ||
    typeof value.expiresAtMs !== "number" ||
    !Number.isSafeInteger(value.expiresAtMs) ||
    !Number.isFinite(nowMs) ||
    nowMs < 0
  )
    return invalid;
  const { hubUrl, hubPublicKeyHex, pairingCode, expiresAtMs } = value;
  return expiresAtMs > nowMs
    ? { ok: true, value: { hubUrl, hubPublicKeyHex, pairingCode, expiresAtMs } }
    : { ok: false, error: "Invitation expired" };
}

export type MobileHubPairingState =
  | { readonly kind: "Unpaired" }
  | { readonly kind: "Scanning" }
  | { readonly kind: "Confirming"; readonly invitation: HubInvitation }
  | {
      readonly kind: "Paired";
      readonly hubUrl: string;
      readonly hubPublicKeyHex: string;
    }
  | { readonly kind: "PairingError"; readonly reason: PairingIssue };

type PairingEvent =
  | { kind: "Scan" }
  | { kind: "Read"; raw: unknown; nowMs: number }
  | { kind: "Confirmed"; nowMs: number }
  | { kind: "Cancel" }
  | { kind: "Failed" };

export function MobileHubPairingStateMachine(
  state: MobileHubPairingState,
  event: PairingEvent,
): MobileHubPairingState {
  if (state.kind === "Paired") return state;
  const failed = {
    kind: "PairingError",
    reason: "Pairing failed",
  } satisfies MobileHubPairingState;
  switch (event.kind) {
    case "Cancel":
      return { kind: "Unpaired" };
    case "Scan":
      return { kind: "Scanning" };
    case "Read": {
      if (state.kind !== "Scanning") return failed;
      const parsed = parseHubPairingQrPayload(event.raw, event.nowMs);
      return parsed.ok
        ? { kind: "Confirming", invitation: parsed.value }
        : { kind: "PairingError", reason: parsed.error };
    }
    case "Confirmed": {
      if (state.kind !== "Confirming") return failed;
      const { hubUrl, hubPublicKeyHex, expiresAtMs } = state.invitation;
      return Number.isFinite(event.nowMs) &&
        event.nowMs >= 0 &&
        event.nowMs < expiresAtMs
        ? { kind: "Paired", hubUrl, hubPublicKeyHex }
        : { kind: "PairingError", reason: "Invitation expired" };
    }
    case "Failed":
      return failed;
    default: {
      const unhandled: never = event;
      return unhandled;
    }
  }
}
