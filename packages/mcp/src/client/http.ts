import { err, ok, redactErrorMessage, type Result } from "@cominutes/core";
import type { ExternalMcpCredentialStore } from "./credentials";
import { validateExternalMcpUrl } from "./endpoints";
import {
  createOAuth21Client,
  type OAuth21Client,
  type OAuthFetchFn,
} from "./oauth";
import {
  defaultMcpHttpTransport,
  type McpHttpRequest,
  type McpHttpResponse,
} from "./transport";
import {
  DEFAULT_MCP_MAX_RESPONSE_BYTES,
  DEFAULT_MCP_REQUEST_TIMEOUT_MS,
  MAX_TOOLS_LIST_PAGES,
  MCP_PROTOCOL_VERSION,
  parseInitializeResult,
  parseJsonRpcMessage,
  parseToolCallResult,
  parseToolsListPage,
  serverRequestReply,
  type ServerRequest,
  type CallExternalMcpToolInput,
  type ExternalMcpClientError,
  type ExternalMcpInitializeResult,
  type ExternalMcpToolCallResult,
  type ExternalMcpToolDefinition,
  type ExternalMcpTransportClient,
  type HttpExternalMcpServerConfig,
} from "./types";

export type HttpExternalMcpClientOptions = {
  readonly credentialStore: ExternalMcpCredentialStore;
  readonly oauthClient?: OAuth21Client | undefined;
  readonly fetchFn?: OAuthFetchFn | undefined;
};

function parseSessionId(
  headers: McpHttpResponse["headers"],
): Result<string | undefined, ExternalMcpClientError> {
  const id = headers["mcp-session-id"];
  if (id !== undefined && !/^[\x21-\x7e]+$/.test(id)) {
    return err({ kind: "invalid-response", message: "Invalid MCP session ID" });
  }
  return ok(id);
}

function parseSseFrame(
  block: string,
  expectedId: number,
  onRequest: (request: ServerRequest) => void,
): Result<unknown, ExternalMcpClientError> | undefined {
  const dataLines: string[] = [];
  for (const line of block.split("\n")) {
    if (line.startsWith(":") || line.length === 0) continue;
    if (line.startsWith("data:")) {
      const value = line.slice(5);
      dataLines.push(value.startsWith(" ") ? value.slice(1) : value);
    }
  }
  if (dataLines.length === 0) return undefined;
  const joinedData = dataLines.join("\n").trim();
  if (joinedData.length === 0 || joinedData === "[DONE]") return undefined;

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(joinedData);
  } catch {
    return err({
      kind: "invalid-response",
      message: "HTTP MCP SSE frame contained invalid JSON",
    });
  }
  const rpcRes = parseJsonRpcMessage(parsedJson);
  if (!rpcRes.ok) return rpcRes;
  const msg = rpcRes.value;
  switch (msg.kind) {
    case "notification":
      return undefined;
    case "server-request":
      onRequest(msg);
      return undefined;
    case "response":
      return msg.id === expectedId ? msg.outcome : undefined;
    default: {
      const exhaustive: never = msg;
      return exhaustive;
    }
  }
}

function createSseReader(
  expectedId: number,
  onRequest: (request: ServerRequest) => void,
) {
  let block = "";
  let afterCr = false;
  let result: Result<unknown, ExternalMcpClientError> | undefined;
  function consume(text: string): boolean {
    for (const char of text) {
      if (afterCr && char === "\n") {
        afterCr = false;
        continue;
      }
      afterCr = char === "\r";
      if (!afterCr && char !== "\n") {
        block += char;
      } else if (block.endsWith("\n")) {
        result = parseSseFrame(block, expectedId, onRequest);
        if (result !== undefined) return true;
        block = "";
      } else if (block.length > 0) {
        block += "\n";
      }
    }
    return false;
  }
  return {
    consume,
    finish(text: string): Result<unknown, ExternalMcpClientError> {
      if (result === undefined) consume(text + "\n\n");
      return (
        result ??
        err({
          kind: "invalid-response",
          message:
            "HTTP MCP SSE stream closed without matching JSON-RPC response",
        })
      );
    },
  };
}

export function createHttpExternalMcpClient(
  config: HttpExternalMcpServerConfig,
  options: HttpExternalMcpClientOptions,
): ExternalMcpTransportClient {
  const fetchFn = options.fetchFn ?? defaultMcpHttpTransport;
  const oauthClient =
    options.oauthClient ??
    createOAuth21Client({ credentialStore: options.credentialStore, fetchFn });
  const defaultTimeoutMs = Math.max(
    1,
    config.timeoutMs ?? DEFAULT_MCP_REQUEST_TIMEOUT_MS,
  );
  const maxResponseBytes = Math.max(
    1,
    config.maxResponseBytes ?? DEFAULT_MCP_MAX_RESPONSE_BYTES,
  );

  let sessionId: string | undefined;
  let connected = false;
  let closed = false;
  let nextRequestId = 1;

  function buildBaseHeaders(
    accessToken: string | undefined,
    requestSessionId = sessionId,
  ): Record<string, string> {
    const headers: Record<string, string> = Object.create(null);
    if (config.headers !== undefined) {
      for (const [key, value] of Object.entries(config.headers)) {
        if (
          key.toLowerCase() === "authorization" &&
          config.oauth !== undefined
        ) {
          continue;
        }
        headers[key] = value;
      }
    }
    headers["content-type"] = "application/json";
    headers["accept"] = "application/json, text/event-stream";
    if (requestSessionId !== undefined) {
      headers["mcp-session-id"] = requestSessionId;
    }
    if (accessToken !== undefined) {
      headers["authorization"] = `Bearer ${accessToken}`;
    }
    return headers;
  }

  async function resolveBearerToken(
    signal?: AbortSignal,
  ): Promise<Result<string | undefined, ExternalMcpClientError>> {
    if (config.oauth === undefined) {
      return ok(undefined);
    }
    const tokenRes = await oauthClient.getValidAccessToken({
      serverId: config.serverId,
      clientId: config.oauth.clientId,
      tokenEndpoint: config.oauth.tokenEndpoint,
      resource: config.oauth.resource,
      signal,
    });
    if (!tokenRes.ok) {
      return err({
        kind: "unauthorized",
        message: redactErrorMessage(
          `OAuth token unavailable (${tokenRes.error.kind})`,
        ),
      });
    }
    return ok(tokenRes.value.accessToken);
  }

  async function postJsonRpc(input: {
    readonly payload: Record<string, unknown>;
    readonly expectedId: number | undefined;
    readonly signal?: AbortSignal | undefined;
    readonly timeoutMs?: number | undefined;
  }): Promise<Result<unknown, ExternalMcpClientError>> {
    if (closed) {
      return err({
        kind: "already-closed",
        message: "HTTP MCP client is closed",
      });
    }
    const validatedUrl = validateExternalMcpUrl(config.endpointUrl);
    if (!validatedUrl.ok) return validatedUrl;

    const timeoutMs = Math.max(1, input.timeoutMs ?? defaultTimeoutMs);
    const initialTokenRes = await resolveBearerToken(input.signal);
    if (!initialTokenRes.ok) return initialTokenRes;
    let accessToken = initialTokenRes.value;

    for (let attempt = 0; attempt < 2; attempt++) {
      let responseSession: ReturnType<typeof parseSessionId> | undefined;
      const post = async (
        payload: Record<string, unknown>,
        callbacks: Pick<
          McpHttpRequest,
          "onHeaders" | "onEventStreamChunk"
        > = {},
      ) =>
        fetchFn({
          ...callbacks,
          url: validatedUrl.value.toString(),
          method: "POST",
          headers: buildBaseHeaders(
            accessToken,
            responseSession?.ok ? responseSession.value : undefined,
          ),
          body: JSON.stringify(payload),
          timeoutMs,
          maxResponseBytes,
          signal: input.signal,
        });
      const reader =
        input.expectedId === undefined
          ? undefined
          : createSseReader(input.expectedId, (request) => {
              void post(serverRequestReply(request)).catch(() => undefined);
            });
      const transportRes = await post(input.payload, {
        onHeaders(headers) {
          responseSession = parseSessionId(headers);
        },
        onEventStreamChunk:
          reader === undefined
            ? undefined
            : (text) => responseSession?.ok === false || reader.consume(text),
      });
      if (!transportRes.ok) {
        return transportRes;
      }

      const response = transportRes.value;
      if (response.status >= 200 && response.status < 300) {
        const returnedSession =
          responseSession ?? parseSessionId(response.headers);
        if (!returnedSession.ok) return returnedSession;
        sessionId = returnedSession.value ?? sessionId;
      }

      if (response.status === 401) {
        if (attempt === 0 && config.oauth !== undefined) {
          const refreshed = await oauthClient.refreshAccessToken({
            serverId: config.serverId,
            clientId: config.oauth.clientId,
            tokenEndpoint: config.oauth.tokenEndpoint,
            resource: config.oauth.resource,
            failedAccessToken: accessToken,
            signal: input.signal,
          });
          if (!refreshed.ok) {
            return err({
              kind: "unauthorized",
              message: redactErrorMessage(
                `HTTP MCP 401 refresh failed (${refreshed.error.kind})`,
              ),
            });
          }
          accessToken = refreshed.value.accessToken;
          continue;
        }
        return err({
          kind: "unauthorized",
          message: "HTTP MCP server rejected bearer credentials with 401",
        });
      }

      if (input.expectedId === undefined) {
        if (response.status >= 200 && response.status < 300) {
          return ok(undefined);
        }
        return err({
          kind: "http-error",
          status: response.status,
          message: `HTTP MCP notification failed with status ${response.status}`,
        });
      }

      if (response.status < 200 || response.status >= 300) {
        return err({
          kind: "http-error",
          status: response.status,
          message: `HTTP MCP request failed with status ${response.status}`,
        });
      }

      const contentType = (
        response.headers["content-type"] ?? "application/json"
      ).toLowerCase();

      if (reader !== undefined && contentType.includes("text/event-stream")) {
        return reader.finish(response.bodyText);
      }

      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(response.bodyText);
      } catch {
        return err({
          kind: "invalid-response",
          message: "HTTP MCP server returned invalid JSON",
        });
      }
      const rpcRes = parseJsonRpcMessage(parsedJson);
      if (!rpcRes.ok) return rpcRes;
      const msg = rpcRes.value;
      if (msg.kind !== "response" || msg.id !== input.expectedId) {
        return err({
          kind: "invalid-response",
          message: "HTTP MCP expected a matching JSON-RPC response",
        });
      }
      return msg.outcome;
    }

    return err({
      kind: "unauthorized",
      message: "HTTP MCP request failed after bounded refresh retry",
    });
  }

  return {
    serverId: config.serverId,

    async connect(
      signal,
    ): Promise<Result<ExternalMcpInitializeResult, ExternalMcpClientError>> {
      if (closed) {
        return err({
          kind: "already-closed",
          message: "HTTP MCP client is closed",
        });
      }
      if (config.oauth !== undefined) {
        const validTokenUrl = validateExternalMcpUrl(
          config.oauth.tokenEndpoint,
        );
        if (!validTokenUrl.ok) return validTokenUrl;
        const validResource = validateExternalMcpUrl(config.oauth.resource);
        if (!validResource.ok) return validResource;
      }

      const id = nextRequestId++;
      const initRes = await postJsonRpc({
        payload: {
          jsonrpc: "2.0",
          id,
          method: "initialize",
          params: {
            protocolVersion: MCP_PROTOCOL_VERSION,
            capabilities: {},
            clientInfo: {
              name: "cominutes-external-mcp",
              version: "0.1.0",
            },
          },
        },
        expectedId: id,
        signal,
      });
      if (!initRes.ok) return initRes;

      const parsed = parseInitializeResult(initRes.value, sessionId);
      if (!parsed.ok) return parsed;

      const notifyRes = await postJsonRpc({
        payload: {
          jsonrpc: "2.0",
          method: "notifications/initialized",
          params: {},
        },
        expectedId: undefined,
        signal,
      });
      if (!notifyRes.ok) return notifyRes;

      connected = true;
      return parsed;
    },

    async listTools(
      signal,
    ): Promise<
      Result<readonly ExternalMcpToolDefinition[], ExternalMcpClientError>
    > {
      if (!connected || closed) {
        return err({
          kind: "not-connected",
          message: "HTTP MCP client must connect before listTools",
        });
      }
      const allTools: ExternalMcpToolDefinition[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < MAX_TOOLS_LIST_PAGES; page++) {
        const id = nextRequestId++;
        const rpcRes = await postJsonRpc({
          payload: {
            jsonrpc: "2.0",
            id,
            method: "tools/list",
            params: cursor === undefined ? {} : { cursor },
          },
          expectedId: id,
          signal,
        });
        if (!rpcRes.ok) return rpcRes;
        const parsed = parseToolsListPage(rpcRes.value);
        if (!parsed.ok) return parsed;
        allTools.push(...parsed.value.tools);
        if (parsed.value.nextCursor === undefined) {
          return ok(allTools);
        }
        cursor = parsed.value.nextCursor;
      }
      return err({
        kind: "invalid-response",
        message: "HTTP MCP tools/list pagination exceeded maximum page limit",
      });
    },

    async callTool(
      input: CallExternalMcpToolInput,
    ): Promise<Result<ExternalMcpToolCallResult, ExternalMcpClientError>> {
      if (!connected || closed) {
        return err({
          kind: "not-connected",
          message: "HTTP MCP client must connect before callTool",
        });
      }
      const id = nextRequestId++;
      const rpcRes = await postJsonRpc({
        payload: {
          jsonrpc: "2.0",
          id,
          method: "tools/call",
          params: {
            name: input.name,
            arguments: input.arguments,
          },
        },
        expectedId: id,
        signal: input.signal,
        timeoutMs: input.timeoutMs,
      });
      if (!rpcRes.ok) return rpcRes;
      return parseToolCallResult(rpcRes.value);
    },

    async close() {
      closed = true;
      connected = false;
      sessionId = undefined;
    },
  };
}
