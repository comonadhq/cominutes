import { expect, test } from "bun:test";
import { ok } from "@cominutes/core";
import {
  createExternalMcpRegistry,
  createInMemoryCredentialStore,
} from "../src/index";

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
