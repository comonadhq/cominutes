import { err, ok, redactErrorMessage, type Result } from "@cominutes/core";
import type { ExternalMcpCredentialStore } from "./credentials";
import { validateExternalMcpUrl } from "./endpoints";
import { createHttpExternalMcpClient } from "./http";
import type { OAuth21Client, OAuthFetchFn } from "./oauth";
import { createStdioExternalMcpClient } from "./stdio";
import type {
  CallExternalMcpToolInput,
  ExternalMcpClientError,
  ExternalMcpServerConfig,
  ExternalMcpServerStatus,
  ExternalMcpToolCallResult,
  ExternalMcpToolDefinition,
  ExternalMcpTransportClient,
} from "./types";

export type ExternalMcpRegistryError =
  | { readonly kind: "invalid-server-config"; readonly message: string }
  | { readonly kind: "server-already-registered"; readonly serverId: string }
  | { readonly kind: "server-not-found"; readonly serverId: string }
  | { readonly kind: "server-not-connected"; readonly serverId: string }
  | {
      readonly kind: "client-error";
      readonly serverId: string;
      readonly cause: ExternalMcpClientError;
    };

export type ExternalMcpRegistryOptions = {
  readonly credentialStore: ExternalMcpCredentialStore;
  readonly oauthClient?: OAuth21Client | undefined;
  readonly fetchFn?: OAuthFetchFn | undefined;
  readonly nowMs?: (() => number) | undefined;
  readonly createTransportClient?:
    | ((config: ExternalMcpServerConfig) => ExternalMcpTransportClient)
    | undefined;
};

type ServerEntry = {
  readonly config: ExternalMcpServerConfig;
  client: ExternalMcpTransportClient | undefined;
  generation: AbortController;
  status: ExternalMcpServerStatus;
  tools: Map<string, ExternalMcpToolDefinition>;
};

export interface ExternalMcpRegistry {
  readonly registerServer: (
    config: ExternalMcpServerConfig,
  ) => Result<void, ExternalMcpRegistryError>;
  readonly unregisterServer: (
    serverId: string,
  ) => Promise<Result<void, ExternalMcpRegistryError>>;
  readonly connect: (
    serverId: string,
    signal?: AbortSignal,
  ) => Promise<Result<ExternalMcpServerStatus, ExternalMcpRegistryError>>;
  readonly disconnect: (
    serverId: string,
  ) => Promise<Result<void, ExternalMcpRegistryError>>;
  readonly listTools: (
    serverId: string,
    options?: {
      readonly refresh?: boolean | undefined;
      readonly signal?: AbortSignal | undefined;
    },
  ) => Promise<
    Result<readonly ExternalMcpToolDefinition[], ExternalMcpRegistryError>
  >;
  readonly getTool: (
    serverId: string,
    toolName: string,
  ) => ExternalMcpToolDefinition | undefined;
  readonly callTool: (
    serverId: string,
    input: CallExternalMcpToolInput,
  ) => Promise<Result<ExternalMcpToolCallResult, ExternalMcpRegistryError>>;
  readonly getServerStatus: (
    serverId: string,
  ) => ExternalMcpServerStatus | undefined;
  readonly listServers: () => readonly ExternalMcpServerStatus[];
  readonly closeAll: () => Promise<void>;
}

function validateServerConfig(
  config: ExternalMcpServerConfig,
): Result<void, ExternalMcpRegistryError> {
  if (config.serverId.trim().length === 0) {
    return err({
      kind: "invalid-server-config",
      message: "serverId must be non-empty",
    });
  }
  if (config.displayName.trim().length === 0) {
    return err({
      kind: "invalid-server-config",
      message: "displayName must be non-empty",
    });
  }
  switch (config.transport) {
    case "stdio":
      if (config.command.trim().length === 0) {
        return err({
          kind: "invalid-server-config",
          message: "stdio server command must be non-empty",
        });
      }
      return ok(undefined);
    case "http": {
      const validEndpoint = validateExternalMcpUrl(config.endpointUrl);
      if (!validEndpoint.ok) {
        return err({
          kind: "invalid-server-config",
          message: `Invalid HTTP endpoint (${validEndpoint.error.reason})`,
        });
      }
      if (config.oauth !== undefined) {
        const validToken = validateExternalMcpUrl(config.oauth.tokenEndpoint);
        if (!validToken.ok) {
          return err({
            kind: "invalid-server-config",
            message: `Invalid OAuth tokenEndpoint (${validToken.error.reason})`,
          });
        }
        const validResource = validateExternalMcpUrl(config.oauth.resource);
        if (!validResource.ok) {
          return err({
            kind: "invalid-server-config",
            message: `Invalid OAuth resource (${validResource.error.reason})`,
          });
        }
      }
      return ok(undefined);
    }
    default: {
      const exhaustive: never = config;
      return exhaustive;
    }
  }
}

export function createExternalMcpRegistry(
  options: ExternalMcpRegistryOptions,
): ExternalMcpRegistry {
  const nowMs = options.nowMs ?? (() => Date.now());
  const servers = new Map<string, ServerEntry>();

  function makeClient(
    config: ExternalMcpServerConfig,
  ): ExternalMcpTransportClient {
    if (options.createTransportClient !== undefined) {
      return options.createTransportClient(config);
    }
    switch (config.transport) {
      case "stdio":
        return createStdioExternalMcpClient(config);
      case "http":
        return createHttpExternalMcpClient(config, {
          credentialStore: options.credentialStore,
          oauthClient: options.oauthClient,
          fetchFn: options.fetchFn,
        });
      default: {
        const exhaustive: never = config;
        return exhaustive;
      }
    }
  }

  function detach(entry: ServerEntry): ExternalMcpTransportClient | undefined {
    const client = entry.client;
    entry.client = undefined;
    entry.tools.clear();
    entry.status = { state: "Disconnected", serverId: entry.status.serverId };
    entry.generation.abort();
    return client;
  }

  return {
    registerServer(config) {
      const valid = validateServerConfig(config);
      if (!valid.ok) return valid;
      const serverId = config.serverId.trim();
      if (servers.has(serverId)) {
        return err({ kind: "server-already-registered", serverId });
      }
      servers.set(serverId, {
        config,
        client: undefined,
        generation: new AbortController(),
        status: { state: "Disconnected", serverId },
        tools: new Map(),
      });
      return ok(undefined);
    },

    async unregisterServer(serverId) {
      const entry = servers.get(serverId);
      if (entry === undefined) {
        return err({ kind: "server-not-found", serverId });
      }
      servers.delete(serverId);
      await detach(entry)?.close();
      return ok(undefined);
    },

    async connect(serverId, signal) {
      const entry = servers.get(serverId);
      if (entry === undefined) {
        return err({ kind: "server-not-found", serverId });
      }
      const previous = detach(entry);
      const generation = new AbortController();
      entry.generation = generation;
      entry.status = { state: "Connecting", serverId };
      const cancelled = () =>
        err<ExternalMcpRegistryError>({
          kind: "server-not-connected",
          serverId,
        });
      const failed = async (error: ExternalMcpClientError) => {
        if (generation.signal.aborted) return cancelled();
        const client = entry.client;
        entry.client = undefined;
        entry.tools.clear();
        let cause = error;
        try {
          await client?.close();
        } catch {
          cause = {
            kind: "transport-error",
            message: "MCP client cleanup failed",
          };
        }
        if (generation.signal.aborted) return cancelled();
        entry.status = {
          state: "Error",
          serverId,
          errorCode: cause.kind,
          errorMessage: redactErrorMessage(
            "message" in cause ? cause.message : cause.reason,
          ),
        };
        return err<ExternalMcpRegistryError>({
          kind: "client-error",
          serverId,
          cause,
        });
      };

      try {
        if (previous !== undefined) {
          await previous.close();
          if (generation.signal.aborted) return cancelled();
        }
        const client = makeClient(entry.config);
        entry.client = client;
        const connectionSignal =
          signal === undefined
            ? generation.signal
            : AbortSignal.any([signal, generation.signal]);
        const initRes = await client.connect(connectionSignal);
        if (generation.signal.aborted) return cancelled();
        if (!initRes.ok) return failed(initRes.error);

        const toolsRes = await client.listTools(connectionSignal);
        if (generation.signal.aborted) return cancelled();
        if (!toolsRes.ok) return failed(toolsRes.error);

        for (const tool of toolsRes.value) {
          entry.tools.set(tool.name, tool);
        }
        entry.status = {
          state: "Connected",
          serverId,
          protocolVersion: initRes.value.protocolVersion,
          serverName: initRes.value.serverInfo.name,
          toolCount: entry.tools.size,
          connectedAtMs: nowMs(),
        };
        return ok(entry.status);
      } catch {
        return failed({
          kind: "transport-error",
          message: "MCP client connection failed",
        });
      }
    },

    async disconnect(serverId) {
      const entry = servers.get(serverId);
      if (entry === undefined) {
        return err({ kind: "server-not-found", serverId });
      }
      await detach(entry)?.close();
      return ok(undefined);
    },

    async listTools(serverId, listOptions) {
      const entry = servers.get(serverId);
      if (entry === undefined) {
        return err({ kind: "server-not-found", serverId });
      }
      if (entry.client === undefined || entry.status.state !== "Connected") {
        return err({ kind: "server-not-connected", serverId });
      }
      if (listOptions?.refresh === true) {
        const generation = entry.generation;
        const refreshed = await entry.client.listTools(listOptions.signal);
        if (generation.signal.aborted)
          return err({ kind: "server-not-connected", serverId });
        if (!refreshed.ok) {
          return err({
            kind: "client-error",
            serverId,
            cause: refreshed.error,
          });
        }
        entry.tools.clear();
        for (const tool of refreshed.value) {
          entry.tools.set(tool.name, tool);
        }
        entry.status = {
          ...entry.status,
          toolCount: entry.tools.size,
        };
      }
      return ok(Array.from(entry.tools.values()));
    },

    getTool(serverId, toolName) {
      return servers.get(serverId)?.tools.get(toolName);
    },

    async callTool(serverId, input) {
      const entry = servers.get(serverId);
      if (entry === undefined) {
        return err({ kind: "server-not-found", serverId });
      }
      if (entry.client === undefined || entry.status.state !== "Connected") {
        return err({ kind: "server-not-connected", serverId });
      }
      const generation = entry.generation;
      const called = await entry.client.callTool(input);
      if (!called.ok) {
        return err({
          kind: "client-error",
          serverId,
          cause: called.error,
        });
      }
      if (generation.signal.aborted)
        return err({ kind: "server-not-connected", serverId });
      return ok(called.value);
    },

    getServerStatus(serverId) {
      return servers.get(serverId)?.status;
    },

    listServers() {
      return Array.from(servers.values(), (entry) => entry.status);
    },

    async closeAll() {
      const closing: Array<Promise<void>> = [];
      for (const entry of servers.values()) {
        const client = detach(entry);
        if (client !== undefined) closing.push(client.close());
      }
      await Promise.allSettled(closing);
    },
  };
}
