import { createHash } from "node:crypto";
import { getEventListeners } from "node:events";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ok } from "@cominutes/core";
import { afterEach, describe, expect, test } from "bun:test";
import {
  createAuthorizationRequest,
  createExternalMcpRegistry,
  createHttpExternalMcpClient,
  createInMemoryCredentialStore,
  createOAuth21Client,
  defaultMcpHttpTransport,
  discoverAuthorizationServerMetadata,
  discoverProtectedResourceMetadata,
  generatePkcePair,
  parseWwwAuthenticateResourceMetadata,
  validateExternalMcpUrl,
  type HttpExternalMcpServerConfig,
  type OAuthFetchFn,
} from "../src/index";

function toBase64Url(buf: Uint8Array): string {
  return Buffer.from(buf)
    .toString("base64")
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll(/=+$/g, "");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

describe("OAuth 2.1 PKCE and Streamable HTTP/SSE ExternalMcp client", () => {
  const servers: Array<ReturnType<typeof Bun.serve>> = [];

  afterEach(() => {
    while (servers.length > 0) {
      const server = servers.pop();
      if (server !== undefined) {
        server.stop(true);
      }
    }
  });

  const oauthInput = {
    serverId: "calendar",
    clientId: "desktop",
    resource: "https://calendar.example.test/mcp",
    tokenEndpoint: "https://auth.example.test/token",
  };

  test("resource binding applies to cached tokens, direct refresh and default HTTP clients", async () => {
    const credentialStore = createInMemoryCredentialStore();
    const client = createOAuth21Client({ credentialStore });
    await credentialStore.setToken(oauthInput.serverId, {
      accessToken: "fixture",
      tokenType: "Bearer",
      resource: "https://mail.example.test/mcp",
    });
    expect(await client.getValidAccessToken(oauthInput)).toMatchObject({
      ok: false,
      error: { kind: "oauth-resource-mismatch" },
    });
    expect(
      await client.refreshAccessToken({
        ...oauthInput,
        failedAccessToken: "old",
      }),
    ).toMatchObject({ ok: false, error: { kind: "oauth-resource-mismatch" } });
    let calls = 0;
    const http = createHttpExternalMcpClient(
      {
        serverId: oauthInput.serverId,
        displayName: "Calendar",
        transport: "http",
        endpointUrl: oauthInput.resource,
        oauth: oauthInput,
      },
      {
        credentialStore,
        fetchFn: async () => {
          calls++;
          return {
            ok: true,
            value: { status: 401, headers: {}, bodyText: "" },
          };
        },
      },
    );
    expect(await http.connect()).toMatchObject({
      ok: false,
      error: { kind: "unauthorized" },
    });
    expect(calls).toBe(0);
    await credentialStore.setToken(oauthInput.serverId, {
      accessToken: "fixture",
      tokenType: "Bearer",
    });
    expect(await client.getValidAccessToken(oauthInput)).toMatchObject({
      ok: false,
      error: { kind: "oauth-resource-mismatch" },
    });
  });

  test.each(["direct", "registry"])(
    "the %s HTTP client refreshes an unexpired token once after a 401",
    async (mode) => {
      const credentialStore = createInMemoryCredentialStore();
      await credentialStore.setToken(oauthInput.serverId, {
        accessToken: "cached",
        tokenType: "Bearer",
        refreshToken: "fixture-refresh",
        expiresAtMs: Date.now() + 3_600_000,
        resource: oauthInput.resource,
      });
      const config: HttpExternalMcpServerConfig = {
        serverId: oauthInput.serverId,
        displayName: "Calendar",
        transport: "http",
        endpointUrl: oauthInput.resource,
        oauth: oauthInput,
      };
      const grants: Array<string | null> = [];
      const attempts: Array<string | undefined> = [];
      const response = (status: number, payload?: unknown) =>
        ok({ status, headers: {}, bodyText: JSON.stringify(payload) ?? "" });
      const fetchFn: OAuthFetchFn = async ({ url, headers, body }) => {
        if (url === oauthInput.tokenEndpoint) {
          const form = new URLSearchParams(body);
          grants.push(form.get("grant_type"));
          expect(form.get("refresh_token")).toBe("fixture-refresh");
          return response(200, { access_token: "fresh", token_type: "Bearer" });
        }
        const rpc: unknown = JSON.parse(body ?? "");
        if (!isRecord(rpc)) throw new Error("Expected an MCP request");
        if (rpc["method"] === "notifications/initialized") return response(202);
        const envelope = { jsonrpc: "2.0", id: rpc["id"] };
        if (rpc["method"] === "tools/list") {
          return response(200, { ...envelope, result: { tools: [] } });
        }
        attempts.push(headers["authorization"]);
        if (headers["authorization"] !== "Bearer fresh") return response(401);
        return response(200, {
          ...envelope,
          result: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            serverInfo: { name: "Calendar", version: "1" },
          },
        });
      };
      const options = { credentialStore, fetchFn };
      const registry = createExternalMcpRegistry(options);
      registry.registerServer(config);
      const connection =
        mode === "registry"
          ? await registry.connect(config.serverId)
          : await createHttpExternalMcpClient(config, options).connect();
      expect(grants).toEqual(["refresh_token"]);
      expect(attempts).toEqual(["Bearer cached", "Bearer fresh"]);
      expect(connection.ok).toBe(true);
    },
  );

  test("a 30-second access token is usable and the next refresh uses the rotated token", async () => {
    const credentialStore = createInMemoryCredentialStore();
    await credentialStore.setToken(oauthInput.serverId, {
      accessToken: "old",
      tokenType: "Bearer",
      refreshToken: "rot-1",
      expiresAtMs: 100,
      resource: oauthInput.resource,
    });
    const grants: Array<string | null> = [];
    const client = createOAuth21Client({
      credentialStore,
      nowMs: () => 100,
      fetchFn: async ({ body }) => {
        grants.push(new URLSearchParams(body).get("refresh_token"));
        return ok({
          status: 200,
          headers: {},
          bodyText: JSON.stringify({
            access_token: "access-" + grants.length,
            refresh_token: "rot-" + (grants.length + 1),
            expires_in: 30,
          }),
        });
      },
    });

    const first = await client.getValidAccessToken(oauthInput);
    expect(await credentialStore.getToken(oauthInput.serverId)).toMatchObject({
      ok: true,
      value: { refreshToken: "rot-2" },
    });
    expect(first).toMatchObject({
      ok: true,
      value: { accessToken: "access-1", expiresAtMs: 30_100 },
    });
    expect(await client.getValidAccessToken(oauthInput)).toMatchObject({
      ok: true,
      value: { accessToken: "access-2" },
    });
    expect(grants).toEqual(["rot-1", "rot-2"]);
  });

  test("a refresh keeps the rotation if the access token expires during storage", async () => {
    const store = createInMemoryCredentialStore();
    await store.setToken(oauthInput.serverId, {
      accessToken: "old",
      tokenType: "Bearer",
      refreshToken: "rot-1",
      resource: oauthInput.resource,
    });
    let now = 100;
    const client = createOAuth21Client({
      credentialStore: {
        ...store,
        async setToken(serverId, token) {
          now += 1_000;
          return store.setToken(serverId, token);
        },
      },
      nowMs: () => now,
      fetchFn: async () =>
        ok({
          status: 200,
          headers: {},
          bodyText: JSON.stringify({
            access_token: "short",
            refresh_token: "rot-2",
            expires_in: 1,
          }),
        }),
    });
    expect(await client.refreshAccessToken(oauthInput)).toMatchObject({
      ok: false,
      error: { kind: "oauth-token-expired" },
    });
    expect(await store.getToken(oauthInput.serverId)).toMatchObject({
      ok: true,
      value: { refreshToken: "rot-2" },
    });
  });

  test.each(["0", "-1", "1e999", "1e308"])(
    "a refresh with expires_in %s cannot replace the credential or authorize a retry",
    async (lifetime) => {
      const credentialStore = createInMemoryCredentialStore();
      await credentialStore.setToken(oauthInput.serverId, {
        accessToken: "cached",
        tokenType: "Bearer",
        refreshToken: "rot-1",
        resource: oauthInput.resource,
      });
      const attempts: Array<string | undefined> = [];
      const client = createHttpExternalMcpClient(
        {
          serverId: oauthInput.serverId,
          displayName: "Calendar",
          transport: "http",
          endpointUrl: oauthInput.resource,
          oauth: oauthInput,
        },
        {
          credentialStore,
          fetchFn: async ({ url, headers }) => {
            if (url === oauthInput.tokenEndpoint) {
              return ok({
                status: 200,
                headers: {},
                bodyText: `{"access_token":"invalid","refresh_token":"rot-2","expires_in":${lifetime}}`,
              });
            }
            attempts.push(headers["authorization"]);
            return ok({ status: 401, headers: {}, bodyText: "" });
          },
        },
      );
      expect(await client.connect()).toMatchObject({
        ok: false,
        error: { kind: "unauthorized" },
      });
      expect(attempts).toEqual(["Bearer cached"]);
      expect(await credentialStore.getToken(oauthInput.serverId)).toMatchObject(
        {
          ok: true,
          value: { accessToken: "cached", refreshToken: "rot-1" },
        },
      );
    },
  );

  async function exchangeWithLifetime(expiresIn: number) {
    const request = createAuthorizationRequest({
      nowMs: 100,
      ...oauthInput,
      redirectUri: "http://127.0.0.1:9300/oauth",
      authorizationEndpoint: "https://auth.example.test/authorize",
    });
    if (!request.ok) throw new Error(request.error.kind);
    const { pendingSession } = request.value;
    const credentialStore = createInMemoryCredentialStore();
    const oauthClient = createOAuth21Client({
      credentialStore,
      nowMs: () => 100,
      expirySkewMs: 0,
      fetchFn: async () => ({
        ok: true,
        value: {
          status: 200,
          headers: {},
          bodyText: JSON.stringify({
            access_token: "fixture",
            expires_in: expiresIn,
          }),
        },
      }),
    });
    const exchange = await oauthClient.exchangeAuthorizationCode({
      pendingSession,
      tokenEndpoint: oauthInput.tokenEndpoint,
      callback: { state: pendingSession.state, code: "test-code" },
    });
    return { exchange, credentialStore, oauthClient };
  }

  test("zero lifetime expires at exchange and prevents authenticated HTTP requests", async () => {
    const { exchange, credentialStore, oauthClient } =
      await exchangeWithLifetime(0);
    let requests = 0;
    const http = createHttpExternalMcpClient(
      {
        serverId: oauthInput.serverId,
        displayName: "Calendar",
        transport: "http",
        endpointUrl: oauthInput.resource,
        oauth: oauthInput,
      },
      {
        credentialStore,
        oauthClient,
        fetchFn: async () => {
          requests++;
          return {
            ok: true,
            value: { status: 401, headers: {}, bodyText: "" },
          };
        },
      },
    );
    const connection = await http.connect();
    expect({
      requests,
      expiresAtMs: exchange.ok && exchange.value.expiresAtMs,
    }).toEqual({
      requests: 0,
      expiresAtMs: 100,
    });
    expect(connection).toMatchObject({
      ok: false,
      error: { kind: "unauthorized" },
    });
    expect(await oauthClient.getValidAccessToken(oauthInput)).toMatchObject({
      ok: false,
      error: { kind: "oauth-token-expired" },
    });
  });

  test("negative lifetime fails the exchange before storage", async () => {
    const { exchange, credentialStore } = await exchangeWithLifetime(-1);
    expect(exchange).toMatchObject({
      ok: false,
      error: { kind: "oauth-token-exchange-failed" },
    });
    expect(await credentialStore.getToken(oauthInput.serverId)).toEqual({
      ok: true,
      value: undefined,
    });
  });

  test("a fractional lifetime rounds down to milliseconds", async () => {
    const { exchange } = await exchangeWithLifetime(1.2349);
    expect(exchange).toMatchObject({ ok: true, value: { expiresAtMs: 1334 } });
  });

  test("resource binding rejects expired tokens at the skew limit even when refresh fails", async () => {
    const credentialStore = createInMemoryCredentialStore();
    const client = createOAuth21Client({
      credentialStore,
      nowMs: () => 100,
      expirySkewMs: 20,
      fetchFn: async () => ({
        ok: true,
        value: { status: 400, headers: {}, bodyText: "{}" },
      }),
    });
    for (const refreshToken of [undefined, "refresh"]) {
      await credentialStore.setToken(oauthInput.serverId, {
        accessToken: "fixture",
        tokenType: "Bearer",
        resource: oauthInput.resource,
        expiresAtMs: 120,
        refreshToken,
      });
      expect(await client.getValidAccessToken(oauthInput)).toMatchObject({
        ok: false,
        error: { kind: "oauth-token-expired" },
      });
    }
  });

  test.each([
    { suffix: "/", methods: ["S256"], kind: "oauth-issuer-mismatch" },
    { suffix: "", methods: undefined, kind: "oauth-pkce-unsupported" },
    { suffix: "", methods: [], kind: "oauth-pkce-unsupported" },
  ])(
    "strict discovery requires exact issuer and explicit S256 %j",
    async ({ suffix, methods, kind }) => {
      const issuer = "https://auth.example.test";
      const result = await discoverAuthorizationServerMetadata(issuer, {
        fetchFn: async () => ({
          ok: true,
          value: {
            status: 200,
            headers: {},
            bodyText: JSON.stringify({
              issuer: issuer + suffix,
              authorization_endpoint: issuer + "/authorize",
              token_endpoint: issuer + "/token",
              code_challenge_methods_supported: methods,
            }),
          },
        }),
      });
      expect(result).toMatchObject({ ok: false, error: { kind } });
    },
  );

  test.each(["denial", "replay"])(
    "denial callbacks validate and consume state before %s",
    async (mode) => {
      const request = createAuthorizationRequest({
        ...oauthInput,
        redirectUri: "http://127.0.0.1:9300/oauth",
        authorizationEndpoint: "https://auth.example.test/authorize",
      });
      if (!request.ok) throw new Error(request.error.kind);
      const { pendingSession } = request.value;
      const { state } = pendingSession;
      let exchanges = 0;
      const client = createOAuth21Client({
        credentialStore: createInMemoryCredentialStore(),
        fetchFn: async () => {
          exchanges++;
          return {
            ok: true,
            value: {
              status: 200,
              headers: {},
              bodyText: JSON.stringify({ access_token: "fixture" }),
            },
          };
        },
      });
      const input = { pendingSession, tokenEndpoint: oauthInput.tokenEndpoint };
      if (mode === "denial") {
        expect(
          await client.exchangeAuthorizationCode({
            ...input,
            callback: { state: "unknown", error: "access_denied" },
          }),
        ).toEqual({ ok: false, error: { kind: "oauth-state-mismatch" } });
      }
      const denied = client.exchangeAuthorizationCode({
        ...input,
        callback: { state, error: "access_denied" },
      });
      const replay = client.exchangeAuthorizationCode({
        ...input,
        callback: { state, code: "test-code" },
      });
      expect(await denied).toMatchObject({
        ok: false,
        error: { kind: "oauth-authorization-denied" },
      });
      expect(await replay).toEqual({
        ok: false,
        error: { kind: "oauth-state-mismatch" },
      });
      expect(exchanges).toBe(0);
    },
  );

  test.each(["application/json", "text/event-stream"])(
    "an invalid session ID on %s prevents all follow-up posts",
    async (contentType) => {
      let posts = 0;
      const client = createHttpExternalMcpClient(
        {
          transport: "http",
          serverId: "echo",
          displayName: "Echo",
          endpointUrl: oauthInput.resource,
        },
        {
          credentialStore: createInMemoryCredentialStore(),
          fetchFn: async ({ onHeaders, onEventStreamChunk }) => {
            if (++posts > 1)
              return ok({ status: 202, headers: {}, bodyText: "" });
            const headers = {
              "content-type": contentType,
              "mcp-session-id": "session\r\nX-Other: fixture",
            };
            const result = '{"jsonrpc":"2.0","id":1,"result":{}}';
            if (contentType === "text/event-stream") {
              onHeaders?.(headers);
              onEventStreamChunk?.(
                'data: {"jsonrpc":"2.0","id":"srv","method":"ping"}\n\n' +
                  "data: " +
                  result +
                  "\n\n",
              );
              return ok({ status: 200, headers, bodyText: "" });
            }
            return ok({ status: 200, headers, bodyText: result });
          },
        },
      );
      const connection = await client.connect();
      expect(posts).toBe(1);
      expect(connection).toMatchObject({
        ok: false,
        error: { kind: "invalid-response" },
      });
    },
  );

  function initializeStream(
    id: unknown,
    method: string,
    accepted: Promise<boolean>,
  ) {
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        const send = (message: unknown) =>
          controller.enqueue(
            new TextEncoder().encode(
              "data: " + JSON.stringify(message) + "\n\n",
            ),
          );
        send({ jsonrpc: "2.0", id: "srv-1", method });
        if (await accepted) {
          send({ jsonrpc: "2.0", id, result: {} });
        }
        controller.close();
      },
    });
    return new Response(stream, {
      headers: {
        "content-type": "text/event-stream",
        "mcp-session-id": "sess-init-1",
      },
    });
  }

  test.each(["ping", "roots/list"])(
    "the SSE initialize response assigns the session before the %s reply",
    async (method) => {
      const accepted = Promise.withResolvers<boolean>();
      const posts: unknown[] = [];
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(req) {
          const rpc: unknown = await req.json();
          if (!isRecord(rpc)) return new Response(null, { status: 400 });
          if (rpc["method"] === "initialize") {
            return initializeStream(rpc["id"], method, accepted.promise);
          }
          const session = req.headers.get("mcp-session-id");
          posts.push({ method: req.method, session, rpc });
          const valid = session === "sess-init-1";
          if (rpc["id"] === "srv-1") accepted.resolve(valid);
          return new Response(null, { status: valid ? 202 : 400 });
        },
      });
      servers.push(server);
      const client = createHttpExternalMcpClient(
        {
          transport: "http",
          serverId: "echo",
          displayName: "Echo",
          endpointUrl: "http://127.0.0.1:" + server.port + "/mcp",
          timeoutMs: 1500,
        },
        { credentialStore: createInMemoryCredentialStore() },
      );
      try {
        const connection = await client.connect();
        expect(posts[0]).toEqual({
          method: "POST",
          session: "sess-init-1",
          rpc: {
            jsonrpc: "2.0",
            id: "srv-1",
            ...(method === "ping"
              ? { result: {} }
              : { error: { code: -32601, message: "Method not found" } }),
          },
        });
        expect(connection).toMatchObject({
          ok: true,
          value: { sessionId: "sess-init-1" },
        });
        expect(posts[1]).toMatchObject({
          session: "sess-init-1",
          rpc: { method: "notifications/initialized" },
        });
      } finally {
        await client.close();
      }
    },
  );

  test.each([
    "expiry",
    "refresh skew",
    "refresh failure",
    "storage rejection",
    "one 401",
    "repeated 401",
  ])("a delayed SSE request checks the access token on %s", async (outcome) => {
    const retry = outcome === "one 401" || outcome === "repeated 401";
    const method = retry ? "roots/list" : "ping";
    let now = 0;
    const grants: Array<string | null> = [];
    const replies: unknown[] = [];
    const expiredPosts: unknown[] = [];
    const accepted = Promise.withResolvers<boolean>();
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        if (new URL(req.url).pathname === "/token") {
          const grant = new URLSearchParams(await req.text()).get(
            "refresh_token",
          );
          grants.push(grant);
          if (grant === "rot-1") {
            return Response.json({
              access_token: "short",
              refresh_token: "rot-2",
              expires_in: 1,
            });
          }
          if (grant === "rot-2" && outcome !== "refresh failure") {
            return Response.json({
              access_token: "fresh",
              refresh_token: "rot-3",
              expires_in: 3600,
            });
          }
          if (grant === "rot-3") {
            return Response.json({ access_token: "retry", expires_in: 3600 });
          }
          return Response.json({ error: "invalid_grant" }, { status: 400 });
        }
        const rpc: unknown = await req.json();
        if (!isRecord(rpc)) return new Response(null, { status: 400 });
        const auth = req.headers.get("authorization");
        if (
          rpc["method"] === "initialize" &&
          auth === "Bearer short" &&
          now === 0
        ) {
          now += outcome === "refresh skew" ? 150 : 1_150;
          return initializeStream(rpc["id"], method, accepted.promise);
        }
        if (
          auth === "Bearer expired" ||
          (auth === "Bearer short" && now >= 1_000)
        )
          expiredPosts.push(rpc);
        const session = req.headers.get("mcp-session-id");
        const valid =
          auth === (retry ? "Bearer retry" : "Bearer fresh") &&
          session === "sess-init-1" &&
          outcome !== "repeated 401";
        if (rpc["id"] === "srv-1") {
          replies.push({ auth, session, rpc });
          if (valid) accepted.resolve(true);
        }
        return new Response(null, { status: valid ? 202 : 401 });
      },
    });
    servers.push(server);
    const base = "http://127.0.0.1:" + server.port;
    const resource = base + "/mcp";
    const credentialStore = createInMemoryCredentialStore();
    await credentialStore.setToken(oauthInput.serverId, {
      accessToken: "expired",
      tokenType: "Bearer",
      expiresAtMs: 0,
      refreshToken: "rot-1",
      resource,
    });
    const client = createHttpExternalMcpClient(
      {
        transport: "http",
        serverId: oauthInput.serverId,
        displayName: "Calendar",
        endpointUrl: resource,
        oauth: {
          clientId: oauthInput.clientId,
          tokenEndpoint: base + "/token",
          resource,
        },
        timeoutMs: 1500,
      },
      {
        credentialStore,
        oauthClient: createOAuth21Client({
          credentialStore: {
            ...credentialStore,
            async setToken(serverId, token) {
              if (
                outcome === "storage rejection" &&
                token.accessToken === "fresh"
              )
                throw new Error("Storage unavailable");
              return credentialStore.setToken(serverId, token);
            },
          },
          nowMs: () => now,
        }),
      },
    );
    const unhandled: unknown[] = [];
    const recordRejection = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", recordRejection);
    try {
      const connection = await client.connect();
      await Bun.sleep(0);
      expect(unhandled).toEqual([]);
      expect(expiredPosts).toEqual([]);
      if (outcome === "refresh failure" || outcome === "storage rejection") {
        expect(replies).toEqual([]);
      } else if (retry) {
        const rpc = {
          jsonrpc: "2.0",
          id: "srv-1",
          error: { code: -32601, message: "Method not found" },
        };
        expect(replies).toEqual([
          { auth: "Bearer fresh", session: "sess-init-1", rpc },
          { auth: "Bearer retry", session: "sess-init-1", rpc },
        ]);
      } else {
        expect(replies).toEqual([
          {
            auth: "Bearer fresh",
            session: "sess-init-1",
            rpc: { jsonrpc: "2.0", id: "srv-1", result: {} },
          },
        ]);
      }
      expect(grants).toEqual(
        retry ? ["rot-1", "rot-2", "rot-3"] : ["rot-1", "rot-2"],
      );
      if (outcome === "storage rejection") {
        expect(connection).toMatchObject({
          ok: false,
          error: { kind: "transport-error" },
        });
      } else if (outcome === "refresh failure" || outcome === "repeated 401") {
        expect(connection).toMatchObject({
          ok: false,
          error: { kind: "unauthorized" },
        });
      } else {
        expect(connection).toMatchObject({
          ok: true,
          value: { sessionId: "sess-init-1" },
        });
      }
    } finally {
      process.off("unhandledRejection", recordRejection);
      accepted.resolve(false);
      await client.close();
    }
  });

  test("answers server requests on SSE before the tools/list response", async () => {
    const reply = Promise.withResolvers<unknown>();
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const rpc: unknown = await req.json();
        if (!isRecord(rpc)) return new Response(null, { status: 400 });
        const id = rpc["id"];
        if (rpc["method"] === "initialize") {
          return Response.json(
            { jsonrpc: "2.0", id, result: {} },
            {
              headers: { "mcp-session-id": "fixture-session" },
            },
          );
        }
        if (rpc["method"] === "tools/list") {
          const stream = new ReadableStream({
            async start(controller) {
              const send = (payload: unknown) =>
                controller.enqueue(
                  new TextEncoder().encode(
                    "data: " + JSON.stringify(payload) + "\n\n",
                  ),
                );
              send({ jsonrpc: "2.0", id: "srv-1", method: "ping" });
              await reply.promise;
              send({
                jsonrpc: "2.0",
                id,
                result: { tools: [{ name: "echo" }] },
              });
              controller.close();
            },
          });
          return new Response(stream, {
            headers: { "content-type": "text/event-stream" },
          });
        }
        if (rpc["method"] === undefined) {
          reply.resolve({
            method: req.method,
            session: req.headers.get("mcp-session-id"),
            rpc,
          });
        }
        return new Response(null, { status: 202 });
      },
    });
    servers.push(server);
    const client = createHttpExternalMcpClient(
      {
        transport: "http",
        serverId: "echo",
        displayName: "Echo",
        endpointUrl: "http://127.0.0.1:" + server.port + "/mcp",
        timeoutMs: 1500,
      },
      { credentialStore: createInMemoryCredentialStore() },
    );
    try {
      expect((await client.connect()).ok).toBe(true);
      expect(await client.listTools()).toMatchObject({
        ok: true,
        value: [{ name: "echo" }],
      });
      expect(await reply.promise).toEqual({
        method: "POST",
        session: "fixture-session",
        rpc: { jsonrpc: "2.0", id: "srv-1", result: {} },
      });
    } finally {
      await client.close();
    }
  });

  test.each([64, 256, 2048])(
    "open SSE stream resolves a split response under a %i byte limit",
    async (maxResponseBytes) => {
      const encoder = new TextEncoder();
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(req) {
          const rpc: unknown = await req.json();
          if (!isRecord(rpc) || rpc["id"] === undefined)
            return new Response(null, { status: 202 });
          const notification =
            'data: {"jsonrpc":"2.0","method":"notifications/progress"}\r\n\r\n';
          const unrelated =
            'data: {"jsonrpc":"2.0","id":77,"result":{}}\r\n\r\n';
          const result = {
            protocolVersion: "2025-03-26",
            capabilities: {},
            serverInfo: {
              name: "Météo",
              version: "1.0.0-fixture-streaming-response",
            },
          };
          const bytes = encoder.encode(
            (maxResponseBytes === 64 ? "" : notification + unrelated) +
              "data: " +
              JSON.stringify({ jsonrpc: "2.0", id: rpc["id"], result }) +
              "\r\n\r\n",
          );
          const split = maxResponseBytes === 64 ? 32 : bytes.indexOf(0xc3) + 1;
          return new Response(
            new ReadableStream<Uint8Array>({
              async start(controller) {
                controller.enqueue(bytes.slice(0, split));
                await Bun.sleep(10);
                controller.enqueue(bytes.slice(split));
              },
            }),
            { headers: { "content-type": "text/event-stream; charset=utf-8" } },
          );
        },
      });
      servers.push(server);
      const client = createHttpExternalMcpClient(
        {
          transport: "http",
          serverId: "weather",
          displayName: "Weather",
          endpointUrl: "http://127.0.0.1:" + server.port + "/mcp",
          timeoutMs: 250,
          maxResponseBytes,
        },
        { credentialStore: createInMemoryCredentialStore() },
      );
      const result = await client.connect();
      await client.close();
      if (maxResponseBytes <= 256)
        expect(result).toMatchObject({
          ok: false,
          error: { kind: "response-too-large" },
        });
      else
        expect(result).toMatchObject({
          ok: true,
          value: { serverInfo: { name: "Météo" } },
        });
    },
  );

  test("validateExternalMcpUrl allows HTTPS and loopback HTTP only and rejects non-HTTPS remote or embedded credentials", () => {
    expect(validateExternalMcpUrl("https://mcp.example.test/v1/mcp").ok).toBe(
      true,
    );
    expect(validateExternalMcpUrl("http://127.0.0.1:4321/mcp").ok).toBe(true);
    expect(validateExternalMcpUrl("http://localhost:8080/mcp").ok).toBe(true);
    expect(validateExternalMcpUrl("http://[::1]:8080/mcp").ok).toBe(true);

    expect(validateExternalMcpUrl("http://mcp.example.test/mcp")).toEqual({
      ok: false,
      error: {
        kind: "invalid-endpoint",
        reason: "insecure-remote-protocol",
      },
    });
    expect(validateExternalMcpUrl("http://localhost.evil.test/mcp").ok).toBe(
      false,
    );
    const credUrl = ["https://user:pass", "mcp.example.test/mcp"].join("@");
    expect(validateExternalMcpUrl(credUrl)).toEqual({
      ok: false,
      error: {
        kind: "invalid-endpoint",
        reason: "embedded-credentials",
      },
    });
    expect(validateExternalMcpUrl("https://mcp.example.test/mcp#frag").ok).toBe(
      false,
    );
    expect(validateExternalMcpUrl("file:///etc/passwd").ok).toBe(false);
  });

  test("live loopback OAuth 2.1 PKCE discovery, RFC 8707 resource binding, CSRF state verification and Streamable HTTP JSON/SSE", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "cominutes-mcp-oauth-"));
    try {
      let currentAccessToken = "at_initial_token_001";
      let currentRefreshToken = "rt_initial_token_001";
      let issuedCode = "";
      let expectedChallenge = "";
      let expectedResource = "";
      let expectedRedirectUri = "";
      let refreshCalls = 0;
      let forceRejectAllTokens = false;
      const seenSessionIds: Array<string | null> = [];
      let baseUrl = "";

      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(req) {
          const url = new URL(req.url);

          if (url.pathname === "/.well-known/oauth-protected-resource/mcp") {
            return Response.json({
              resource: `${baseUrl}/mcp`,
              authorization_servers: [baseUrl],
              scopes_supported: ["calendar:read", "mail:write"],
            });
          }

          if (url.pathname === "/.well-known/oauth-authorization-server") {
            return Response.json({
              issuer: baseUrl,
              authorization_endpoint: `${baseUrl}/oauth/authorize`,
              token_endpoint: `${baseUrl}/oauth/token`,
              code_challenge_methods_supported: ["S256"],
            });
          }

          if (url.pathname === "/oauth/token" && req.method === "POST") {
            const form = new URLSearchParams(await req.text());
            const grantType = form.get("grant_type");
            if (grantType === "authorization_code") {
              const code = form.get("code") ?? "";
              const verifier = form.get("code_verifier") ?? "";
              const resource = form.get("resource") ?? "";
              const redirectUri = form.get("redirect_uri") ?? "";
              const computedChallenge = toBase64Url(
                createHash("sha256").update(verifier, "ascii").digest(),
              );
              if (
                code !== issuedCode ||
                computedChallenge !== expectedChallenge ||
                resource !== expectedResource ||
                redirectUri !== expectedRedirectUri
              ) {
                return Response.json(
                  { error: "invalid_grant" },
                  { status: 400 },
                );
              }
              return Response.json({
                access_token: currentAccessToken,
                token_type: "Bearer",
                refresh_token: currentRefreshToken,
                expires_in: 3600,
                scope: "calendar:read mail:write",
              });
            }

            if (grantType === "refresh_token") {
              refreshCalls += 1;
              await Bun.sleep(25);
              const refresh = form.get("refresh_token");
              const resource = form.get("resource");
              if (
                refresh !== currentRefreshToken ||
                resource !== expectedResource
              ) {
                return Response.json(
                  { error: "invalid_grant" },
                  { status: 400 },
                );
              }
              currentAccessToken = `at_refreshed_token_${refreshCalls}`;
              currentRefreshToken = `rt_refreshed_token_${refreshCalls}`;
              return Response.json({
                access_token: currentAccessToken,
                token_type: "Bearer",
                refresh_token: currentRefreshToken,
                expires_in: 3600,
              });
            }
            return Response.json(
              { error: "unsupported_grant_type" },
              { status: 400 },
            );
          }

          if (url.pathname === "/mcp" && req.method === "POST") {
            const auth = req.headers.get("authorization");
            if (
              forceRejectAllTokens ||
              auth !== `Bearer ${currentAccessToken}`
            ) {
              return new Response(JSON.stringify({ error: "unauthorized" }), {
                status: 401,
                headers: {
                  "content-type": "application/json",
                  "www-authenticate": `Bearer resource_metadata="${baseUrl}/.well-known/oauth-protected-resource/mcp"`,
                },
              });
            }

            const bodyUnknown: unknown = await req.json();
            if (!isRecord(bodyUnknown)) {
              return Response.json({ error: "bad-json" }, { status: 400 });
            }
            const method = bodyUnknown["method"];
            const id = bodyUnknown["id"];

            if (method === "notifications/initialized") {
              seenSessionIds.push(req.headers.get("mcp-session-id"));
              return new Response(null, { status: 202 });
            }

            if (method === "initialize") {
              return new Response(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id,
                  result: {
                    protocolVersion: "2025-03-26",
                    capabilities: { tools: {} },
                    serverInfo: {
                      name: "synthetic-http-mcp",
                      version: "1.0.0",
                    },
                  },
                }),
                {
                  status: 200,
                  headers: {
                    "content-type": "application/json",
                    "mcp-session-id": "sess-live-001",
                  },
                },
              );
            }

            seenSessionIds.push(req.headers.get("mcp-session-id"));

            if (method === "tools/list") {
              return Response.json(
                {
                  jsonrpc: "2.0",
                  id,
                  result: {
                    tools: [
                      {
                        name: "list_calendar_events",
                        description: "List upcoming events",
                        inputSchema: { type: "object", properties: {} },
                        annotations: {
                          readOnlyHint: true,
                          destructiveHint: false,
                        },
                      },
                      {
                        name: "send_mail",
                        description: "Send follow-up mail",
                        inputSchema: { type: "object", properties: {} },
                        annotations: {
                          readOnlyHint: false,
                          destructiveHint: false,
                        },
                      },
                      {
                        name: "unannotated_action",
                        description: "Missing annotations defaults to write",
                        inputSchema: { type: "object", properties: {} },
                      },
                    ],
                  },
                },
                {
                  headers: { "mcp-session-id": "sess-live-001" },
                },
              );
            }

            if (method === "tools/call") {
              const params = isRecord(bodyUnknown["params"])
                ? bodyUnknown["params"]
                : {};
              const toolName =
                typeof params["name"] === "string" ? params["name"] : "";
              const args = isRecord(params["arguments"])
                ? params["arguments"]
                : {};

              if (args["mode"] === "sse") {
                const ssePayload = [
                  ": keep-alive comment",
                  "event: message",
                  `data: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: { progress: 50 } })}`,
                  "",
                  "event: message",
                  `data: ${JSON.stringify({
                    jsonrpc: "2.0",
                    id,
                    result: {
                      content: [{ type: "text", text: `sse-ok:${toolName}` }],
                      isError: false,
                    },
                  })}`,
                  "",
                ].join("\n");
                return new Response(ssePayload, {
                  status: 200,
                  headers: {
                    "content-type": "text/event-stream",
                    "mcp-session-id": "sess-live-001",
                  },
                });
              }

              return Response.json({
                jsonrpc: "2.0",
                id,
                result: {
                  content: [{ type: "text", text: `json-ok:${toolName}` }],
                  isError: false,
                },
              });
            }

            return Response.json({ error: "unknown-method" }, { status: 400 });
          }

          if (url.pathname === "/mcp-oversized") {
            const stream = new ReadableStream<Uint8Array>({
              start(controller) {
                const chunk = new Uint8Array(8_192).fill(0x61);
                for (let i = 0; i < 8; i++) {
                  controller.enqueue(chunk);
                }
                controller.close();
              },
            });
            return new Response(stream, {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }

          if (url.pathname === "/mcp-slow") {
            await Bun.sleep(250);
            return Response.json({ jsonrpc: "2.0", id: 1, result: {} });
          }

          return new Response("not-found", { status: 404 });
        },
      });
      servers.push(server);
      baseUrl = `http://127.0.0.1:${server.port}`;

      const prm = await discoverProtectedResourceMetadata(`${baseUrl}/mcp`);
      expect(prm.ok).toBe(true);
      if (!prm.ok) return;
      expect(prm.value.resource).toBe(`${baseUrl}/mcp`);
      expect(prm.value.authorizationServers).toEqual([baseUrl]);

      const issuerUrl = prm.value.authorizationServers[0];
      expect(issuerUrl).toBeDefined();
      if (issuerUrl === undefined) return;

      const asm = await discoverAuthorizationServerMetadata(issuerUrl);
      expect(asm.ok).toBe(true);
      if (!asm.ok) return;
      expect(asm.value.issuer).toBe(baseUrl);
      expect(asm.value.tokenEndpoint).toBe(`${baseUrl}/oauth/token`);

      const pkce = generatePkcePair();
      expect(pkce.codeChallengeMethod).toBe("S256");
      expect(pkce.codeVerifier.length).toBeGreaterThanOrEqual(43);
      expect(pkce.codeVerifier).not.toContain("=");
      expect(pkce.codeChallenge).not.toContain("=");

      const credentialStore = createInMemoryCredentialStore();
      const oauthClient = createOAuth21Client({
        credentialStore,
      });

      const redirectUri = "http://127.0.0.1:49999/oauth/callback";
      const authReq = createAuthorizationRequest({
        serverId: "srv-calendar",
        clientId: "cominutes-desktop",
        redirectUri,
        resource: prm.value.resource,
        authorizationEndpoint: asm.value.authorizationEndpoint,
        scopes: ["calendar:read", "mail:write"],
      });
      expect(authReq.ok).toBe(true);
      if (!authReq.ok) return;

      const parsedAuthUrl = new URL(authReq.value.authorizationUrl);
      expect(parsedAuthUrl.searchParams.get("code_challenge_method")).toBe(
        "S256",
      );
      expect(parsedAuthUrl.searchParams.get("resource")).toBe(`${baseUrl}/mcp`);
      expect(parsedAuthUrl.searchParams.get("state")).toBe(
        authReq.value.pendingSession.state,
      );

      issuedCode = "authcode_synthetic_001";
      expectedChallenge =
        parsedAuthUrl.searchParams.get("code_challenge") ?? "";
      expectedResource = `${baseUrl}/mcp`;
      expectedRedirectUri = redirectUri;

      const csrfMismatch = await oauthClient.exchangeAuthorizationCode({
        pendingSession: authReq.value.pendingSession,
        tokenEndpoint: asm.value.tokenEndpoint,
        callback: {
          code: issuedCode,
          state: "forged-csrf-state",
        },
      });
      expect(csrfMismatch).toEqual({
        ok: false,
        error: { kind: "oauth-state-mismatch" },
      });

      const exchanged = await oauthClient.exchangeAuthorizationCode({
        pendingSession: authReq.value.pendingSession,
        tokenEndpoint: asm.value.tokenEndpoint,
        callback: {
          code: issuedCode,
          state: authReq.value.pendingSession.state,
        },
      });
      expect(exchanged.ok).toBe(true);
      if (!exchanged.ok) return;
      expect(exchanged.value.accessToken).toBe("at_initial_token_001");
      expect(readdirSync(tempDir)).toEqual([]);

      const replayedExchange = await oauthClient.exchangeAuthorizationCode({
        pendingSession: authReq.value.pendingSession,
        tokenEndpoint: asm.value.tokenEndpoint,
        callback: {
          code: issuedCode,
          state: authReq.value.pendingSession.state,
        },
      });
      expect(replayedExchange).toEqual({
        ok: false,
        error: { kind: "oauth-state-mismatch" },
      });

      expect(
        parseWwwAuthenticateResourceMetadata(
          `Bearer resource_metadata="${baseUrl}/.well-known/oauth-protected-resource/mcp"`,
        ),
      ).toBe(`${baseUrl}/.well-known/oauth-protected-resource/mcp`);
      expect(
        parseWwwAuthenticateResourceMetadata(
          'Bearer resource_metadata="http://evil.example.test/meta"',
        ),
      ).toBeUndefined();

      const stored = await credentialStore.getToken("srv-calendar");
      expect(stored.ok).toBe(true);
      if (!stored.ok) return;
      expect(stored.value?.accessToken).toBe("at_initial_token_001");

      const httpClient = createHttpExternalMcpClient(
        {
          transport: "http",
          serverId: "srv-calendar",
          displayName: "Calendar MCP",
          endpointUrl: `${baseUrl}/mcp`,
          oauth: {
            clientId: "cominutes-desktop",
            tokenEndpoint: asm.value.tokenEndpoint,
            resource: `${baseUrl}/mcp`,
          },
          timeoutMs: 3_000,
          maxResponseBytes: 128 * 1024,
        },
        {
          credentialStore,
          oauthClient,
        },
      );

      const connected = await httpClient.connect();
      expect(connected.ok).toBe(true);
      if (!connected.ok) return;
      expect(connected.value.serverInfo.name).toBe("synthetic-http-mcp");

      const toolsRes = await httpClient.listTools();
      expect(toolsRes.ok).toBe(true);
      if (!toolsRes.ok) return;
      expect(
        toolsRes.value.map((tool) => ({
          name: tool.name,
          riskLevel: tool.riskLevel,
        })),
      ).toEqual([
        { name: "list_calendar_events", riskLevel: "read" },
        { name: "send_mail", riskLevel: "write" },
        { name: "unannotated_action", riskLevel: "write" },
      ]);

      const jsonCall = await httpClient.callTool({
        name: "list_calendar_events",
        arguments: { mode: "json" },
      });
      expect(jsonCall.ok).toBe(true);
      if (!jsonCall.ok) return;
      expect(jsonCall.value.content).toEqual([
        { type: "text", text: "json-ok:list_calendar_events" },
      ]);

      const sseCall = await httpClient.callTool({
        name: "list_calendar_events",
        arguments: { mode: "sse" },
      });
      expect(sseCall.ok).toBe(true);
      if (!sseCall.ok) return;
      expect(sseCall.value.content).toEqual([
        { type: "text", text: "sse-ok:list_calendar_events" },
      ]);

      expect(seenSessionIds.every((sid) => sid === "sess-live-001")).toBe(true);

      currentAccessToken = "at_server_rotated_requiring_refresh";
      const concurrent = await Promise.all([
        httpClient.callTool({
          name: "list_calendar_events",
          arguments: { seq: 1 },
        }),
        httpClient.callTool({
          name: "list_calendar_events",
          arguments: { seq: 2 },
        }),
        httpClient.callTool({
          name: "list_calendar_events",
          arguments: { seq: 3 },
        }),
      ]);
      expect(refreshCalls).toBe(1);
      for (const res of concurrent) {
        expect(res.ok).toBe(true);
      }

      forceRejectAllTokens = true;
      const persistent401 = await httpClient.callTool({
        name: "list_calendar_events",
        arguments: { seq: 4 },
      });
      expect(persistent401.ok).toBe(false);
      if (!persistent401.ok) {
        expect(persistent401.error.kind).toBe("unauthorized");
        if (persistent401.error.kind === "unauthorized") {
          expect(persistent401.error.message).not.toContain(
            "at_refreshed_token",
          );
          expect(persistent401.error.message).not.toContain(
            "rt_refreshed_token",
          );
        }
      }
      expect(refreshCalls).toBe(2);

      await httpClient.close();

      const oversizedClient = createHttpExternalMcpClient(
        {
          transport: "http",
          serverId: "srv-oversized",
          displayName: "Oversized MCP",
          endpointUrl: `${baseUrl}/mcp-oversized`,
          maxResponseBytes: 4_096,
        },
        { credentialStore },
      );
      const oversizedRes = await oversizedClient.connect();
      expect(oversizedRes.ok).toBe(false);
      if (!oversizedRes.ok) {
        expect(oversizedRes.error.kind).toBe("response-too-large");
      }

      const slowClient = createHttpExternalMcpClient(
        {
          transport: "http",
          serverId: "srv-slow",
          displayName: "Slow MCP",
          endpointUrl: `${baseUrl}/mcp-slow`,
          timeoutMs: 50,
        },
        { credentialStore },
      );
      const slowRes = await slowClient.connect();
      expect(slowRes.ok).toBe(false);
      if (!slowRes.ok) {
        expect(slowRes.error.kind).toBe("request-timeout");
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("rejects RFC 8414 issuer mismatch and non-S256 PKCE metadata", async () => {
    let mode: "issuer-mismatch" | "plain-only" = "issuer-mismatch";
    let baseUrl = "";
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        if (mode === "issuer-mismatch") {
          return Response.json({
            issuer: "https://other.example.test",
            authorization_endpoint: `${baseUrl}/authorize`,
            token_endpoint: `${baseUrl}/token`,
            code_challenge_methods_supported: ["S256"],
          });
        }
        return Response.json({
          issuer: baseUrl,
          authorization_endpoint: `${baseUrl}/authorize`,
          token_endpoint: `${baseUrl}/token`,
          code_challenge_methods_supported: ["plain"],
        });
      },
    });
    servers.push(server);
    baseUrl = `http://127.0.0.1:${server.port}`;

    const mismatchRes = await discoverAuthorizationServerMetadata(baseUrl);
    expect(mismatchRes.ok).toBe(false);
    if (!mismatchRes.ok) {
      expect(mismatchRes.error.kind).toBe("oauth-issuer-mismatch");
    }

    mode = "plain-only";
    const plainRes = await discoverAuthorizationServerMetadata(baseUrl);
    expect(plainRes.ok).toBe(false);
    if (!plainRes.ok) {
      expect(plainRes.error.kind).toBe("oauth-pkce-unsupported");
    }
  });
});

function holdRequest() {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let aborted = false;
  return {
    started: started.promise,
    release: release.resolve,
    get aborted() {
      return aborted;
    },
    async wait(request: Request) {
      const onAbort = () => {
        aborted = true;
        release.resolve();
      };
      request.signal.addEventListener("abort", onAbort);
      started.resolve();
      const timer = setTimeout(release.resolve, 1000);
      try {
        await release.promise;
      } finally {
        clearTimeout(timer);
        request.signal.removeEventListener("abort", onAbort);
      }
    },
    done: release.promise,
  };
}

test.each(["close", "disconnect", "unregisterServer", "closeAll"])(
  "%s aborts a pending HTTP tools/call and closes the connection",
  async (method) => {
    const call = holdRequest();
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const rpc: unknown = await request.json();
        if (!isRecord(rpc) || rpc["id"] === undefined)
          return new Response(null, { status: 202 });
        const { id } = rpc;
        if (rpc["method"] === "tools/call") {
          await call.wait(request);
          return Response.json({ jsonrpc: "2.0", id, result: { content: [] } });
        }
        return Response.json({ jsonrpc: "2.0", id, result: { tools: [] } });
      },
    });
    const config: HttpExternalMcpServerConfig = {
      transport: "http",
      serverId: "echo",
      displayName: "Echo",
      endpointUrl: server.url.href,
      timeoutMs: 10000,
    };
    const options = { credentialStore: createInMemoryCredentialStore() };
    const signal = new AbortController().signal;
    const input = { name: "echo", arguments: {}, signal };
    const { serverId } = config;
    try {
      const closed = { kind: "already-closed" };
      if (method === "close") {
        const client = createHttpExternalMcpClient(config, options);
        expect((await client.connect()).ok).toBe(true);
        const pending = client.callTool(input);
        await call.started;
        await client.close();
        expect(await pending).toMatchObject({ ok: false, error: closed });
      } else {
        const registry = createExternalMcpRegistry(options);
        expect(registry.registerServer(config).ok).toBe(true);
        expect((await registry.connect(serverId)).ok).toBe(true);
        const pending = registry.callTool(serverId, input);
        await call.started;
        if (method === "disconnect") await registry.disconnect(serverId);
        else if (method === "unregisterServer")
          await registry.unregisterServer(serverId);
        else await registry.closeAll();
        expect(await pending).toMatchObject({
          ok: false,
          error: { kind: "client-error", cause: closed },
        });
      }
      await call.done;
      expect(call.aborted).toBe(true);
      await server.stop(false);
      expect(server.pendingRequests).toBe(0);
      expect(getEventListeners(signal, "abort")).toHaveLength(0);
    } finally {
      call.release();
      await server.stop(true);
    }
  },
  2500,
);

test("close aborts an SSE reply after the stream returns its result", async () => {
  const reply = holdRequest();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const rpc: unknown = await request.json();
      if (!isRecord(rpc) || rpc["id"] === undefined)
        return new Response(null, { status: 202 });
      if (rpc["id"] === "ping") {
        await reply.wait(request);
        return new Response(null, { status: 202 });
      }
      return new Response(
        'data: {"jsonrpc":"2.0","id":"ping","method":"ping"}\n\n' +
          'data: {"jsonrpc":"2.0","id":1,"result":{}}\n\n',
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  });
  const client = createHttpExternalMcpClient(
    {
      transport: "http",
      serverId: "echo",
      displayName: "Echo",
      endpointUrl: server.url.href,
    },
    { credentialStore: createInMemoryCredentialStore() },
  );
  try {
    expect((await client.connect()).ok).toBe(true);
    await reply.started;
    await client.close();
    await reply.done;
    expect(reply.aborted).toBe(true);
    await server.stop(false);
    expect(server.pendingRequests).toBe(0);
  } finally {
    reply.release();
    await server.stop(true);
  }
});

async function holdRefresh() {
  const credentialStore = createInMemoryCredentialStore();
  let aborts = 0;
  const client = createOAuth21Client({
    async fetchFn(request) {
      const response = await defaultMcpHttpTransport(request);
      if (!response.ok && response.error.kind === "request-aborted") aborts++;
      return response;
    },
    credentialStore: {
      ...credentialStore,
      async getToken(id) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        return credentialStore.getToken(id);
      },
    },
    timeoutMs: 10000,
  });
  const resource = "https://calendar.example.test/mcp";
  const serverId = "calendar";
  await credentialStore.setToken(serverId, {
    accessToken: "expired",
    tokenType: "Bearer",
    refreshToken: "fixture",
    expiresAtMs: 0,
    resource,
  });
  const refresh = holdRequest();
  let requests = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      requests++;
      const grant = new URLSearchParams(await request.text());
      if (requests !== 1 || grant.get("refresh_token") !== "fixture")
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      await refresh.wait(request);
      return Response.json({
        access_token: "fresh",
        refresh_token: "rotated",
        expires_in: 3600,
      });
    },
  });
  return {
    server,
    client,
    refresh,
    input: {
      serverId,
      clientId: "desktop",
      tokenEndpoint: server.url.href,
      resource,
    },
    get aborts() {
      return aborts;
    },
    get requests() {
      return requests;
    },
  };
}

test("the shared refresh continues when the first caller aborts", async () => {
  const fixture = await holdRefresh();
  const { client, input, refresh, server } = fixture;
  const first = new AbortController();
  try {
    const cancelled = client.getValidAccessToken({
      ...input,
      signal: first.signal,
    });
    const remaining = client.getValidAccessToken(input);
    await refresh.started;
    first.abort();
    const result = await Promise.race([cancelled, refresh.done]);
    refresh.release();
    expect(await remaining).toMatchObject({
      ok: true,
      value: { accessToken: "fresh" },
    });
    expect(result).toMatchObject({
      ok: false,
      error: { kind: "request-aborted" },
    });
    expect(refresh.aborted).toBe(false);
    expect(fixture.requests).toBe(1);
    expect(getEventListeners(first.signal, "abort")).toHaveLength(0);
  } finally {
    refresh.release();
    await server.stop(true);
  }
});

test("the shared refresh stops when the last caller aborts", async () => {
  const fixture = await holdRefresh();
  const { client, input, refresh, server } = fixture;
  const first = new AbortController();
  const second = new AbortController();
  try {
    const original = client.getValidAccessToken({
      ...input,
      signal: first.signal,
    });
    const joined = client.getValidAccessToken({
      ...input,
      signal: second.signal,
    });
    await refresh.started;
    second.abort();
    const aborted = { ok: false, error: { kind: "request-aborted" } };
    expect(await Promise.race([joined, refresh.done])).toMatchObject(aborted);
    expect(refresh.aborted).toBe(false);
    first.abort();
    expect(await original).toMatchObject(aborted);
    await refresh.done;
    expect(refresh.aborted).toBe(true);
    expect(fixture.requests).toBe(1);
    await server.stop(false);
    expect(server.pendingRequests).toBe(0);
    expect(getEventListeners(first.signal, "abort")).toHaveLength(0);
    expect(getEventListeners(second.signal, "abort")).toHaveLength(0);
  } finally {
    refresh.release();
    await server.stop(true);
  }
});

test("a late caller can join a shared refresh and keep it active", async () => {
  const fixture = await holdRefresh();
  const { client, input, refresh, server } = fixture;
  const first = new AbortController();
  const late = new AbortController();
  try {
    const original = client.refreshAccessToken({
      ...input,
      signal: first.signal,
    });
    await refresh.started;
    const joined = client.refreshAccessToken({ ...input, signal: late.signal });
    first.abort();
    expect(await original).toMatchObject({
      ok: false,
      error: { kind: "request-aborted" },
    });
    refresh.release();
    expect(await joined).toMatchObject({
      ok: true,
      value: { accessToken: "fresh" },
    });
    expect(fixture.requests).toBe(1);
    expect(getEventListeners(late.signal, "abort")).toHaveLength(0);
  } finally {
    refresh.release();
    await server.stop(true);
  }
});

test.each(["succeeds", "aborts before joining", "aborts after joining"])(
  "a late token lookup %s during a rotating refresh",
  async (outcome) => {
    const fixture = await holdRefresh();
    const { client, input, refresh, server } = fixture;
    const first = new AbortController();
    const second = new AbortController();
    const late = new AbortController();
    const lookup = (signal: AbortSignal) =>
      client.getValidAccessToken({ ...input, signal });
    const aborted = { ok: false, error: { kind: "request-aborted" } };
    try {
      const original = lookup(first.signal);
      const other = lookup(second.signal);
      await refresh.started;
      second.abort();
      expect(await other).toMatchObject(aborted);
      if (outcome === "aborts before joining") late.abort();
      const joined = lookup(late.signal);
      if (late.signal.aborted) expect(await joined).toMatchObject(aborted);
      first.abort();
      expect(await original).toMatchObject(aborted);

      if (outcome === "succeeds") {
        refresh.release();
        expect({
          result: await joined,
          requests: fixture.requests,
          aborts: fixture.aborts,
        }).toMatchObject({
          result: {
            ok: true,
            value: { accessToken: "fresh", refreshToken: "rotated" },
          },
          requests: 1,
          aborts: 0,
        });
      } else {
        if (outcome === "aborts after joining") {
          expect(fixture.aborts).toBe(0);
          late.abort();
          expect(await joined).toMatchObject(aborted);
        }
        await refresh.done;
        expect(refresh.aborted).toBe(true);
        expect(fixture.requests).toBe(1);
        expect(fixture.aborts).toBe(1);
      }
      expect(getEventListeners(late.signal, "abort")).toHaveLength(0);
    } finally {
      refresh.release();
      await server.stop(true);
    }
  },
);
