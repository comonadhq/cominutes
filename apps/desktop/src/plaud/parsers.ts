import { err, ok, type Result } from "@cominutes/core";
import type {
  PlaudBridgeError,
  PlaudDeviceRecording,
  PlaudDeviceStatus,
  PlaudDiscoveredDevice,
  PlaudProbeResult,
  PlaudProtocolBranch,
  PlaudScanResult,
} from "./types";

const SAFE_DEVICE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9:._-]{0,127}$/;
const UNAMBIGUOUS_LEGACY_DEVICE_ID_RE = /^[a-zA-Z0-9.-]+$/;
const SERIAL_FIELD_RE = /\b(?:serial|serialNumber|sn)=[^\s]+/gi;

export function sanitizeSensitiveText(
  text: string,
  secrets: readonly string[] = [],
): string {
  let clean = text.replaceAll(SERIAL_FIELD_RE, "[redacted-serial]");
  for (const secret of secrets) {
    if (secret.length > 0) {
      clean = clean.split(secret).join("[redacted-secret]");
    }
  }
  return clean;
}

export function validatePlaudDeviceId(
  deviceId: string,
): Result<string, PlaudBridgeError> {
  const trimmed = deviceId.trim();
  if (!SAFE_DEVICE_ID_RE.test(trimmed)) {
    return err({
      kind: "invalid-input",
      message:
        "Plaud device ID must start with an alphanumeric character and contain only safe ID characters",
    });
  }
  return ok(trimmed);
}

export function validatePlaudSessionId(
  sessionId: number,
): Result<number, PlaudBridgeError> {
  if (!Number.isInteger(sessionId) || sessionId < 0) {
    return err({
      kind: "invalid-input",
      message: "Plaud session ID must be a non-negative integer",
    });
  }
  return ok(sessionId);
}

export function validatePlaudApiBase(
  apiBase: string,
): Result<string, PlaudBridgeError> {
  let url: URL;
  try {
    url = new URL(apiBase);
  } catch {
    return err({
      kind: "invalid-input",
      message: "Plaud API base must be a valid HTTPS URL",
    });
  }
  if (
    url.protocol !== "https:" ||
    (!url.hostname.endsWith(".plaud.ai") && url.hostname !== "plaud.ai")
  ) {
    return err({
      kind: "invalid-input",
      message: "Plaud API base must use https://*.plaud.ai",
    });
  }
  return ok(url.origin);
}

function isUnreservedDeviceIdByte(byte: number): boolean {
  return (
    (byte >= 0x30 && byte <= 0x39) ||
    (byte >= 0x41 && byte <= 0x5a) ||
    (byte >= 0x61 && byte <= 0x7a) ||
    byte === 0x2d ||
    byte === 0x2e ||
    byte === 0x5f
  );
}

export function plaudRecordingId(deviceId: string, sessionId: number): string {
  if (UNAMBIGUOUS_LEGACY_DEVICE_ID_RE.test(deviceId)) {
    return `plaud:${deviceId}:${sessionId}`;
  }
  const bytes = new TextEncoder().encode(deviceId);
  let encoded = "";
  for (const byte of bytes) {
    encoded += isUnreservedDeviceIdByte(byte)
      ? String.fromCharCode(byte)
      : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return `plaud:v2:${encoded}:${sessionId}`;
}

export function parseScanOutput(
  stdout: string,
): Result<PlaudScanResult, PlaudBridgeError> {
  const devices: PlaudDiscoveredDevice[] = [];
  let peripheralsCount: number | undefined;
  const deviceLineRe = /\bid=(\S+)\s+model=(.+?)\s+portVersion=(\d+)(?=\s|$)/;
  const peripheralsRe = /\bperipherals=(\d+)\b/;

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = sanitizeSensitiveText(rawLine).trim();
    if (line.length === 0) continue;

    const deviceMatch = deviceLineRe.exec(line);
    if (deviceMatch !== null) {
      const id = deviceMatch[1];
      const model = deviceMatch[2]?.trim();
      const rawPort = deviceMatch[3];
      if (id !== undefined && model !== undefined && rawPort !== undefined) {
        const portVersion = Number.parseInt(rawPort, 10);
        if (Number.isInteger(portVersion) && portVersion >= 0) {
          devices.push({ id, model, portVersion });
        }
      }
      continue;
    }

    const periphMatch = peripheralsRe.exec(line);
    if (periphMatch !== null && periphMatch[1] !== undefined) {
      const parsed = Number.parseInt(periphMatch[1], 10);
      if (Number.isInteger(parsed) && parsed >= 0) {
        peripheralsCount = parsed;
      }
    }
  }

  return ok({
    devices,
    peripheralsCount: peripheralsCount ?? devices.length,
  });
}

function parseProtocolBranch(value: string): PlaudProtocolBranch | undefined {
  const normalized = value.trim();
  if (normalized === "ProtocolV10" || normalized === "v10") {
    return "ProtocolV10";
  }
  if (normalized === "ProtocolV20" || normalized === "v20") {
    return "ProtocolV20";
  }
  return undefined;
}

export function parseProbeOutput(
  stdout: string,
): Result<PlaudProbeResult, PlaudBridgeError> {
  const clean = sanitizeSensitiveText(stdout);
  const singleLineRe =
    /\bid=(\S+)\s+model=(.+?)\s+portVersion=(\d+)\s+branch=(\S+)/;
  const singleMatch = singleLineRe.exec(clean);
  if (singleMatch !== null) {
    const id = singleMatch[1];
    const model = singleMatch[2]?.trim();
    const rawPort = singleMatch[3];
    const rawBranch = singleMatch[4];
    const branch =
      rawBranch !== undefined ? parseProtocolBranch(rawBranch) : undefined;
    if (
      id !== undefined &&
      model !== undefined &&
      rawPort !== undefined &&
      branch !== undefined
    ) {
      const portVersion = Number.parseInt(rawPort, 10);
      if (Number.isInteger(portVersion) && portVersion >= 0) {
        return ok({ id, model, portVersion, branch });
      }
    }
  }

  let id: string | undefined;
  let model: string | undefined;
  let portVersion: number | undefined;
  let branch: PlaudProtocolBranch | undefined;

  for (const rawLine of clean.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    const kv = /^([a-zA-Z_]+)\s*[:=]\s*(.+)$/.exec(line);
    if (kv === null || kv[1] === undefined || kv[2] === undefined) continue;
    const key = kv[1];
    const val = kv[2].trim();
    if (key === "id") id = val;
    else if (key === "model") model = val;
    else if (key === "portVersion" || key === "port_version") {
      const parsed = Number.parseInt(val, 10);
      if (Number.isInteger(parsed) && parsed >= 0) portVersion = parsed;
    } else if (key === "branch" || key === "protocol") {
      branch = parseProtocolBranch(val);
    }
  }

  if (
    id === undefined ||
    model === undefined ||
    portVersion === undefined ||
    branch === undefined
  ) {
    return err({
      kind: "parse-error",
      message:
        "Could not parse id, model, portVersion and branch from probe output",
    });
  }

  return ok({ id, model, portVersion, branch });
}

export function parseStatusOutput(
  stdout: string,
): Result<PlaudDeviceStatus, PlaudBridgeError> {
  const clean = sanitizeSensitiveText(stdout);
  const stateMatch = /\bstate\s*[:=]\s*([^\s,]+)/i.exec(clean);
  const recMatch = /\brecording\s*[:=]\s*(true|false|yes|no|1|0)\b/i.exec(
    clean,
  );
  if (stateMatch === null || stateMatch[1] === undefined) {
    return err({
      kind: "parse-error",
      message: "Could not parse device state from plaud-cli status output",
    });
  }
  const state = stateMatch[1].trim();
  let recording: boolean;
  if (recMatch !== null && recMatch[1] !== undefined) {
    const raw = recMatch[1].toLowerCase();
    recording = raw === "true" || raw === "yes" || raw === "1";
  } else {
    recording = state.toLowerCase() === "recording";
  }
  return ok({ state, recording });
}

export function parseListOutput(
  stdout: string,
): Result<readonly PlaudDeviceRecording[], PlaudBridgeError> {
  const recordings: PlaudDeviceRecording[] = [];
  const kvLineRe =
    /\b(?:session|sessionId|session_id)\s*[:=]\s*(\d+)\s+(?:size|fileSize|file_size|bytes)\s*[:=]\s*(\d+)\b/i;
  const pairLineRe = /^(\d+)\s+(\d+)$/;

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = sanitizeSensitiveText(rawLine).trim();
    if (line.length === 0) continue;
    if (/^(?:recordings|total|count)\s*[:=]/i.test(line)) continue;

    const kvMatch = kvLineRe.exec(line);
    if (
      kvMatch !== null &&
      kvMatch[1] !== undefined &&
      kvMatch[2] !== undefined
    ) {
      const sessionId = Number.parseInt(kvMatch[1], 10);
      const fileSize = Number.parseInt(kvMatch[2], 10);
      if (Number.isInteger(sessionId) && Number.isInteger(fileSize)) {
        recordings.push({ sessionId, fileSize });
      }
      continue;
    }

    const pairMatch = pairLineRe.exec(line);
    if (
      pairMatch !== null &&
      pairMatch[1] !== undefined &&
      pairMatch[2] !== undefined
    ) {
      const sessionId = Number.parseInt(pairMatch[1], 10);
      const fileSize = Number.parseInt(pairMatch[2], 10);
      if (Number.isInteger(sessionId) && Number.isInteger(fileSize)) {
        recordings.push({ sessionId, fileSize });
      }
    }
  }

  return ok(recordings);
}
