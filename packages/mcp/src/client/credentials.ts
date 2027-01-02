import { err, ok, type Result } from "@cominutes/core";

export type ExternalMcpOAuthTokenSet = {
  readonly accessToken: string;
  readonly tokenType: "Bearer";
  readonly refreshToken?: string | undefined;
  readonly expiresAtMs?: number | undefined;
  readonly scope?: string | undefined;
  readonly resource?: string | undefined;
};

export type CredentialStoreError =
  | { readonly kind: "invalid-server-id"; readonly serverId: string }
  | { readonly kind: "invalid-token"; readonly message: string }
  | { readonly kind: "storage-error"; readonly message: string };

export interface ExternalMcpCredentialStore {
  readonly getToken: (
    serverId: string,
  ) => Promise<
    Result<ExternalMcpOAuthTokenSet | undefined, CredentialStoreError>
  >;
  readonly setToken: (
    serverId: string,
    token: ExternalMcpOAuthTokenSet,
  ) => Promise<Result<void, CredentialStoreError>>;
  readonly deleteToken: (
    serverId: string,
  ) => Promise<Result<void, CredentialStoreError>>;
}

export type InMemoryCredentialStore = ExternalMcpCredentialStore & {
  readonly hasToken: (serverId: string) => boolean;
  readonly clear: () => void;
};

function cloneToken(token: ExternalMcpOAuthTokenSet): ExternalMcpOAuthTokenSet {
  return {
    accessToken: token.accessToken,
    tokenType: token.tokenType,
    refreshToken: token.refreshToken,
    expiresAtMs: token.expiresAtMs,
    scope: token.scope,
    resource: token.resource,
  };
}

export function createInMemoryCredentialStore(): InMemoryCredentialStore {
  const tokens = new Map<string, ExternalMcpOAuthTokenSet>();

  return {
    async getToken(serverId) {
      const normalized = serverId.trim();
      if (normalized.length === 0) {
        return err({ kind: "invalid-server-id", serverId });
      }
      const existing = tokens.get(normalized);
      return ok(existing === undefined ? undefined : cloneToken(existing));
    },

    async setToken(serverId, token) {
      const normalized = serverId.trim();
      if (normalized.length === 0) {
        return err({ kind: "invalid-server-id", serverId });
      }
      if (token.accessToken.trim().length === 0) {
        return err({
          kind: "invalid-token",
          message: "accessToken must be non-empty",
        });
      }
      if (token.tokenType !== "Bearer") {
        return err({
          kind: "invalid-token",
          message: "Only Bearer tokens are supported",
        });
      }
      tokens.set(normalized, cloneToken(token));
      return ok(undefined);
    },

    async deleteToken(serverId) {
      const normalized = serverId.trim();
      if (normalized.length === 0) {
        return err({ kind: "invalid-server-id", serverId });
      }
      tokens.delete(normalized);
      return ok(undefined);
    },

    hasToken(serverId) {
      return tokens.has(serverId.trim());
    },

    clear() {
      tokens.clear();
    },
  };
}
