import {
  classifyExternalMcpToolRisk,
  err,
  ok,
  redactErrorMessage,
  type ExternalMcpToolAnnotations,
  type ExternalMcpToolRisk,
  type Result,
} from "@cominutes/core";
import type { ExternalMcpEndpointError } from "./endpoints";

export const MCP_PROTOCOL_VERSION = "2025-03-26" as const;

export const DEFAULT_MCP_REQUEST_TIMEOUT_MS = 30_000;
export const DEFAULT_MCP_MAX_FRAME_BYTES = 4 * 1024 * 1024;
export const DEFAULT_MCP_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
export const MAX_TOOLS_LIST_PAGES = 50;

export type ExternalMcpToolDefinition = {
  readonly name: string;
  readonly description?: string | undefined;
  readonly inputSchema: Readonly<Record<string, unknown>>;
  readonly annotations?: ExternalMcpToolAnnotations | undefined;
  readonly riskLevel: ExternalMcpToolRisk;
};

export type ExternalMcpContentBlock =
  | { readonly type: "text"; readonly text: string }
  | {
      readonly type: "resource";
      readonly uri: string;
      readonly text?: string | undefined;
      readonly mimeType?: string | undefined;
    }
  | { readonly type: "unknown"; readonly rawType: string };

export type ExternalMcpToolCallResult = {
  readonly content: readonly ExternalMcpContentBlock[];
  readonly structuredContent?: Readonly<Record<string, unknown>> | undefined;
  readonly isError: boolean;
};

export type ExternalMcpInitializeResult = {
  readonly protocolVersion: string;
  readonly serverInfo: {
    readonly name: string;
    readonly version: string;
  };
  readonly sessionId?: string | undefined;
};

export type ExternalMcpOAuthServerConfig = {
  readonly clientId: string;
  readonly tokenEndpoint: string;
  readonly resource: string;
  readonly authorizationEndpoint?: string | undefined;
  readonly scopes?: readonly string[] | undefined;
};

export type StdioExternalMcpServerConfig = {
  readonly transport: "stdio";
  readonly serverId: string;
  readonly displayName: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd?: string | undefined;
  readonly envAllowlist?: readonly string[] | undefined;
  readonly extraEnv?: Readonly<Record<string, string>> | undefined;
  readonly timeoutMs?: number | undefined;
  readonly maxFrameBytes?: number | undefined;
  readonly killGraceMs?: number | undefined;
};

export type HttpExternalMcpServerConfig = {
  readonly transport: "http";
  readonly serverId: string;
  readonly displayName: string;
  readonly endpointUrl: string;
  readonly oauth?: ExternalMcpOAuthServerConfig | undefined;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly timeoutMs?: number | undefined;
  readonly maxResponseBytes?: number | undefined;
};

export type ExternalMcpServerConfig =
  StdioExternalMcpServerConfig | HttpExternalMcpServerConfig;

export type ExternalMcpServerStatus =
  | { readonly state: "Disconnected"; readonly serverId: string }
  | { readonly state: "Connecting"; readonly serverId: string }
  | {
      readonly state: "Connected";
      readonly serverId: string;
      readonly protocolVersion: string;
      readonly serverName: string;
      readonly toolCount: number;
      readonly connectedAtMs: number;
    }
  | {
      readonly state: "Error";
      readonly serverId: string;
      readonly errorCode: string;
      readonly errorMessage: string;
    };

export type ExternalMcpClientError =
  | ExternalMcpEndpointError
  | { readonly kind: "not-connected"; readonly message: string }
  | { readonly kind: "already-closed"; readonly message: string }
  | { readonly kind: "spawn-failed"; readonly message: string }
  | { readonly kind: "process-exited"; readonly message: string }
  | { readonly kind: "stdin-write-failed"; readonly message: string }
  | { readonly kind: "frame-too-large"; readonly message: string }
  | { readonly kind: "response-too-large"; readonly message: string }
  | { readonly kind: "request-timeout"; readonly message: string }
  | { readonly kind: "request-aborted"; readonly message: string }
  | { readonly kind: "unauthorized"; readonly message: string }
  | {
      readonly kind: "http-error";
      readonly status: number;
      readonly message: string;
    }
  | {
      readonly kind: "jsonrpc-error";
      readonly code: number;
      readonly message: string;
    }
  | { readonly kind: "invalid-response"; readonly message: string }
  | { readonly kind: "transport-error"; readonly message: string };

export type CallExternalMcpToolInput = {
  readonly name: string;
  readonly arguments: Readonly<Record<string, unknown>>;
  readonly signal?: AbortSignal | undefined;
  readonly timeoutMs?: number | undefined;
};

export interface ExternalMcpTransportClient {
  readonly serverId: string;
  readonly connect: (
    signal?: AbortSignal,
  ) => Promise<Result<ExternalMcpInitializeResult, ExternalMcpClientError>>;
  readonly listTools: (
    signal?: AbortSignal,
  ) => Promise<
    Result<readonly ExternalMcpToolDefinition[], ExternalMcpClientError>
  >;
  readonly callTool: (
    input: CallExternalMcpToolInput,
  ) => Promise<Result<ExternalMcpToolCallResult, ExternalMcpClientError>>;
  readonly close: () => Promise<void>;
}

export function isPlainObject(
  value: unknown,
): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function readOptionalString(
  record: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = record[key];
  return typeof value === "string" ? value : undefined;
}

export function readOptionalBoolean(
  record: Record<string, unknown>,
  key: string,
): boolean | undefined {
  const value = record[key];
  return typeof value === "boolean" ? value : undefined;
}

export type ServerRequest = {
  readonly kind: "server-request";
  readonly id: string | number;
  readonly method: string;
  readonly params?:
    Readonly<Record<string, unknown>> | readonly unknown[] | undefined;
};

export type ParsedJsonRpcResponse =
  | {
      readonly kind: "response";
      readonly id: number;
      readonly outcome: Result<
        unknown,
        Extract<ExternalMcpClientError, { kind: "jsonrpc-error" }>
      >;
    }
  | { readonly kind: "notification"; readonly method: string }
  | ServerRequest;

export function serverRequestReply({ id, method }: ServerRequest) {
  return method === "ping"
    ? { jsonrpc: "2.0", id, result: {} }
    : {
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: "Method not found" },
      };
}

export function parseJsonRpcMessage(
  raw: unknown,
): Result<ParsedJsonRpcResponse, ExternalMcpClientError> {
  if (!isPlainObject(raw)) {
    return err({
      kind: "invalid-response",
      message: "JSON-RPC payload must be an object",
    });
  }
  if (raw["jsonrpc"] !== "2.0") {
    return err({
      kind: "invalid-response",
      message: "Unsupported JSON-RPC version",
    });
  }
  const id = raw["id"];
  const hasResult = Object.hasOwn(raw, "result");
  const hasError = Object.hasOwn(raw, "error");
  if (Object.hasOwn(raw, "method")) {
    const method = raw["method"];
    const params = raw["params"];
    if (
      typeof method !== "string" ||
      hasResult ||
      hasError ||
      (params !== undefined && !isPlainObject(params) && !Array.isArray(params))
    ) {
      return err({
        kind: "invalid-response",
        message: "Invalid JSON-RPC request or notification",
      });
    }
    if (!Object.hasOwn(raw, "id")) return ok({ kind: "notification", method });
    if (
      typeof id === "string" ||
      (typeof id === "number" && Number.isSafeInteger(id))
    ) {
      return ok({ kind: "server-request", id, method, params });
    }
    return err({
      kind: "invalid-response",
      message: "Invalid JSON-RPC request id",
    });
  }
  if (typeof id !== "number" || !Number.isSafeInteger(id)) {
    return err({
      kind: "invalid-response",
      message: "JSON-RPC response id must be a safe integer",
    });
  }
  if (hasResult === hasError) {
    return err({
      kind: "invalid-response",
      message: "JSON-RPC response requires exactly one result or error",
    });
  }
  if (hasResult)
    return ok({ kind: "response", id, outcome: ok(raw["result"]) });
  const error = raw["error"];
  if (
    !isPlainObject(error) ||
    typeof error["code"] !== "number" ||
    !Number.isSafeInteger(error["code"]) ||
    typeof error["message"] !== "string"
  ) {
    return err({ kind: "invalid-response", message: "Invalid JSON-RPC error" });
  }
  return ok({
    kind: "response",
    id,
    outcome: err({
      kind: "jsonrpc-error",
      code: error["code"],
      message: redactErrorMessage(error["message"]),
    }),
  });
}

export function parseInitializeResult(
  raw: unknown,
  sessionId?: string,
): Result<ExternalMcpInitializeResult, ExternalMcpClientError> {
  if (!isPlainObject(raw)) {
    return err({
      kind: "invalid-response",
      message: "Initialize result must be an object",
    });
  }
  const protocolVersion =
    readOptionalString(raw, "protocolVersion") ?? MCP_PROTOCOL_VERSION;
  const serverInfoRaw = raw["serverInfo"];
  const serverName = isPlainObject(serverInfoRaw)
    ? (readOptionalString(serverInfoRaw, "name") ?? "external-mcp")
    : "external-mcp";
  const serverVersion = isPlainObject(serverInfoRaw)
    ? (readOptionalString(serverInfoRaw, "version") ?? "0.0.0")
    : "0.0.0";
  return ok({
    protocolVersion,
    serverInfo: {
      name: serverName,
      version: serverVersion,
    },
    sessionId,
  });
}

function parseToolAnnotations(
  raw: unknown,
): ExternalMcpToolAnnotations | undefined {
  if (!isPlainObject(raw)) {
    return undefined;
  }
  return {
    title: readOptionalString(raw, "title"),
    readOnlyHint: readOptionalBoolean(raw, "readOnlyHint"),
    destructiveHint: readOptionalBoolean(raw, "destructiveHint"),
    idempotentHint: readOptionalBoolean(raw, "idempotentHint"),
    openWorldHint: readOptionalBoolean(raw, "openWorldHint"),
  };
}

export function parseToolsListPage(raw: unknown): Result<
  {
    readonly tools: readonly ExternalMcpToolDefinition[];
    readonly nextCursor?: string | undefined;
  },
  ExternalMcpClientError
> {
  if (!isPlainObject(raw) || !Array.isArray(raw["tools"])) {
    return err({
      kind: "invalid-response",
      message: "tools/list result must contain a tools array",
    });
  }
  const tools: ExternalMcpToolDefinition[] = [];
  for (const item of raw["tools"]) {
    if (!isPlainObject(item)) {
      return err({
        kind: "invalid-response",
        message: "Each tool definition must be an object",
      });
    }
    const name = readOptionalString(item, "name")?.trim();
    if (name === undefined || name.length === 0) {
      return err({
        kind: "invalid-response",
        message: "Tool definition missing non-empty name",
      });
    }
    const description = readOptionalString(item, "description");
    const inputSchemaRaw = item["inputSchema"];
    const inputSchema: Readonly<Record<string, unknown>> = isPlainObject(
      inputSchemaRaw,
    )
      ? inputSchemaRaw
      : { type: "object", properties: {} };
    const annotations = parseToolAnnotations(item["annotations"]);
    tools.push({
      name,
      description,
      inputSchema,
      annotations,
      riskLevel: classifyExternalMcpToolRisk(annotations),
    });
  }
  const rawCursor = readOptionalString(raw, "nextCursor")?.trim();
  const nextCursor =
    rawCursor !== undefined && rawCursor.length > 0 ? rawCursor : undefined;
  return ok({ tools, nextCursor });
}

export function parseToolCallResult(
  raw: unknown,
): Result<ExternalMcpToolCallResult, ExternalMcpClientError> {
  if (!isPlainObject(raw)) {
    return err({
      kind: "invalid-response",
      message: "tools/call result must be an object",
    });
  }
  const rawContent = raw["content"];
  if (!Array.isArray(rawContent)) {
    return err({
      kind: "invalid-response",
      message: "tools/call result missing content array",
    });
  }
  const content: ExternalMcpContentBlock[] = [];
  for (const block of rawContent) {
    if (!isPlainObject(block)) {
      return err({
        kind: "invalid-response",
        message: "tools/call content item must be an object",
      });
    }
    const blockType = readOptionalString(block, "type");
    if (blockType === "text") {
      const text = readOptionalString(block, "text");
      if (text === undefined) {
        return err({
          kind: "invalid-response",
          message: "text content block missing text field",
        });
      }
      content.push({ type: "text", text });
    } else if (blockType === "resource") {
      const resource = isPlainObject(block["resource"])
        ? block["resource"]
        : block;
      const uri = readOptionalString(resource, "uri") ?? "";
      content.push({
        type: "resource",
        uri,
        text: readOptionalString(resource, "text"),
        mimeType: readOptionalString(resource, "mimeType"),
      });
    } else {
      content.push({ type: "unknown", rawType: blockType ?? "unknown" });
    }
  }
  const structuredContent = isPlainObject(raw["structuredContent"])
    ? raw["structuredContent"]
    : undefined;
  const isError = raw["isError"] === true;
  return ok({ content, structuredContent, isError });
}
