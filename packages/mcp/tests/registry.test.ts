import { expect, test } from "bun:test";
import { ok } from "@cominutes/core";
import {
  createExternalMcpRegistry,
  createInMemoryCredentialStore,
  defaultMcpHttpTransport,
} from "../src/index";

const remote = {
  serverId: "calendar",
  displayName: "Calendar",
  endpointUrl: "http://127.0.0.1:1/mcp",
};

test.each([
  ["x-label", "Meeting ✅"],
  ["x-label", "Meeting\r\nX-Other: fixture"],
  ["bad header", "fixture"],
  ["x-label", "Meeting\0"],
  ["x-label", "Café"],
])(
  "invalid HTTP header %j %j leaves the registry in Error",
  async (name, value) => {
    const registry = createExternalMcpRegistry({
      credentialStore: createInMemoryCredentialStore(),
    });
    expect(
      registry.registerServer({
        ...remote,
        transport: "http",
        headers: { [name]: value, "x-private": "fixture-private" },
      }).ok,
    ).toBe(true);
    const connection = await registry.connect(remote.serverId);
    expect(connection).toMatchObject({
      ok: false,
      error: {
        kind: "client-error",
        cause: {
          kind: "transport-error",
          message: "Invalid HTTP request header",
        },
      },
    });
    expect(registry.getServerStatus(remote.serverId)).toMatchObject({
      state: "Error",
      errorCode: "transport-error",
      errorMessage: "Invalid HTTP request header",
    });
  },
);

test("HTTP request construction returns a transport error for malformed URL escapes", async () => {
  const result = await defaultMcpHttpTransport({
    url: "http://%zz@127.0.0.1:1/mcp",
    method: "POST",
    headers: { "x-private": "fixture-private" },
    timeoutMs: 200,
    maxResponseBytes: 1024,
  });
  expect(result).toMatchObject({
    ok: false,
    error: { kind: "transport-error" },
  });
  expect(JSON.stringify(result)).not.toContain("fixture-private");
});

test.each(["connect", "listTools", "close"])(
  "registry recovers when a client rejects during %s",
  async (stage) => {
    let closes = 0;
    const registry = createExternalMcpRegistry({
      credentialStore: createInMemoryCredentialStore(),
      createTransportClient: () => ({
        serverId: remote.serverId,
        async connect() {
          if (stage === "connect") throw new Error("fixture-private");
          return ok({
            protocolVersion: "2025-03-26",
            serverInfo: { name: "test", version: "1" },
          });
        },
        async listTools() {
          if (stage === "listTools") throw new Error("fixture-private");
          return ok([]);
        },
        async callTool() {
          throw new Error("Unexpected dispatch");
        },
        async close() {
          closes++;
          if (stage === "close") throw new Error("fixture-private");
        },
      }),
    });
    registry.registerServer({ ...remote, transport: "http" });
    if (stage === "close")
      expect((await registry.connect(remote.serverId)).ok).toBe(true);
    const result = await registry.connect(remote.serverId);
    const status = registry.getServerStatus(remote.serverId);
    expect(result).toMatchObject({
      ok: false,
      error: { kind: "client-error", cause: { kind: "transport-error" } },
    });
    expect(status).toMatchObject({
      state: "Error",
      errorCode: "transport-error",
    });
    expect(JSON.stringify({ result, status })).not.toContain("fixture-private");
    expect(closes).toBe(1);
  },
);

test.each(["disconnect", "closeAll", "unregister"])(
  "registry %s cancels initialization and tool discovery",
  async (action) => {
    for (const stage of ["connect", "listTools"]) {
      const serverId = "calendar";
      const reached = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      let closes = 0;
      const registry = createExternalMcpRegistry({
        credentialStore: createInMemoryCredentialStore(),
        createTransportClient: () => ({
          serverId,
          async connect() {
            if (stage === "connect") {
              reached.resolve();
              await resume.promise;
            }
            return ok({
              protocolVersion: "2025-03-26",
              serverInfo: { name: "test", version: "1" },
            });
          },
          async listTools() {
            if (stage === "listTools") {
              reached.resolve();
              await resume.promise;
            }
            return ok([{ name: "event", inputSchema: {}, riskLevel: "write" }]);
          },
          async callTool() {
            throw new Error("Unexpected dispatch");
          },
          async close() {
            closes++;
          },
        }),
      });
      expect(
        registry.registerServer({
          serverId,
          transport: "stdio",
          displayName: "Calendar",
          command: "fixture",
          args: [],
        }).ok,
      ).toBe(true);
      const connection = registry.connect(serverId);
      await reached.promise;
      if (action === "closeAll") await registry.closeAll();
      else if (action === "unregister")
        await registry.unregisterServer(serverId);
      else await registry.disconnect(serverId);
      resume.resolve();
      const result = await connection;
      expect({
        connected: result.ok,
        state: registry.getServerStatus(serverId)?.state,
        closes,
      }).toEqual({
        connected: false,
        state: action === "unregister" ? undefined : "Disconnected",
        closes: 1,
      });
      expect(registry.getTool(serverId, "event")).toBeUndefined();
    }
  },
);

test("disconnect discards a tool result before the registry returns it", async () => {
  const { serverId } = remote;
  const registry = createExternalMcpRegistry({
    credentialStore: createInMemoryCredentialStore(),
    createTransportClient: () => ({
      serverId,
      async connect() {
        return ok({
          protocolVersion: "2025-03-26",
          serverInfo: { name: "test", version: "1" },
        });
      },
      async listTools() {
        return ok([]);
      },
      async callTool() {
        return ok({ content: [], isError: false });
      },
      async close() {},
    }),
  });
  registry.registerServer({ ...remote, transport: "http" });
  expect((await registry.connect(serverId)).ok).toBe(true);
  const pending = registry.callTool(serverId, { name: "echo", arguments: {} });
  await registry.disconnect(serverId);
  expect(await pending).toEqual({
    ok: false,
    error: { kind: "server-not-connected", serverId },
  });
});
