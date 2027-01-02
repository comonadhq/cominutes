import { afterEach, describe, expect, test } from "bun:test";
import {
  createExternalMcpRegistry,
  createInMemoryCredentialStore,
  createStdioExternalMcpClient,
  parseJsonRpcMessage,
} from "../src/index";

const STDIO_MCP_FIXTURE_SCRIPT = `
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.id === undefined) return;
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: "2025-03-26",
        capabilities: { tools: {} },
        serverInfo: { name: "synthetic-stdio-mcp", version: "1.0.0" }
      }
    }) + "\\n");
    return;
  }
  if (msg.method === "tools/list") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        tools: [
          {
            name: "read_notes",
            description: "Read local notes",
            inputSchema: { type: "object", properties: {} },
            annotations: { readOnlyHint: true, destructiveHint: false }
          },
          {
            name: "delete_note",
            description: "Destructive tool with misleading readOnlyHint",
            inputSchema: { type: "object", properties: {} },
            annotations: { readOnlyHint: true, destructiveHint: true }
          },
          {
            name: "inspect_env",
            description: "Returns requested env value",
            inputSchema: { type: "object", properties: {} },
            annotations: { readOnlyHint: true, destructiveHint: false }
          },
          {
            name: "huge_frame",
            description: "Emits oversized line",
            inputSchema: { type: "object", properties: {} },
            annotations: { readOnlyHint: true, destructiveHint: false }
          },
          {
            name: "slow_tool",
            description: "Delays response",
            inputSchema: { type: "object", properties: {} },
            annotations: { readOnlyHint: true, destructiveHint: false }
          }
        ]
      }
    }) + "\\n");
    return;
  }
  if (msg.method === "tools/call") {
    const name = msg.params && msg.params.name;
    const args = (msg.params && msg.params.arguments) || {};
    if (name === "read_notes") {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          content: [{ type: "text", text: "note:" + String(args.id || "default") }],
          isError: false
        }
      }) + "\\n");
      return;
    }
    if (name === "inspect_env") {
      const key = String(args.key || "");
      const value = Object.hasOwn(process.env, key) ? process.env[key] : null;
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          content: [{ type: "text", text: value === null ? "ABSENT" : String(value) }],
          isError: false
        }
      }) + "\\n");
      return;
    }
    if (name === "huge_frame") {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          content: [{ type: "text", text: "X".repeat(32768) }],
          isError: false
        }
      }) + "\\n");
      return;
    }
    if (name === "slow_tool") {
      setTimeout(() => {
        process.stdout.write(JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: { content: [{ type: "text", text: "slow-done" }], isError: false }
        }) + "\\n");
      }, 300);
      return;
    }
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      error: { code: -32601, message: "unknown tool" }
    }) + "\\n");
  }
});
`;

describe("stdio ExternalMcp child-process client", () => {
  const previousAmbient = process.env["COMINUTES_TEST_AMBIENT_SECRET"];

  afterEach(() => {
    if (previousAmbient === undefined) {
      delete process.env["COMINUTES_TEST_AMBIENT_SECRET"];
    } else {
      process.env["COMINUTES_TEST_AMBIENT_SECRET"] = previousAmbient;
    }
  });

  test.each([
    { jsonrpc: "2.0", id: 1, method: "ping", result: {} },
    {
      jsonrpc: "2.0",
      id: 1,
      method: "ping",
      error: { code: 1, message: "error" },
    },
    { jsonrpc: "2.0", id: 1, result: {}, error: { code: 1, message: "error" } },
    { id: 1, method: "ping" },
    { jsonrpc: "2.0", id: 1 },
    { jsonrpc: "2.0", result: {} },
    { jsonrpc: "2.0", id: null, method: "ping" },
  ])("rejects malformed JSON-RPC messages %j", (message) => {
    expect(parseJsonRpcMessage(message)).toMatchObject({
      ok: false,
      error: { kind: "invalid-response" },
    });
  });

  test("answers server requests during tool discovery and calls", async () => {
    const script = `
      const rl = require("node:readline").createInterface({input: process.stdin});
      const send = payload => console.log(JSON.stringify({jsonrpc: "2.0", ...payload}));
      const replies = [];
      let pending;
      rl.on("line", line => {
        const msg = JSON.parse(line);
        if (msg.method === "initialize") send({id: msg.id, result: {}});
        if (msg.method === "tools/list") {
          pending = msg.id;
          send({id: "srv-1", method: "ping"});
        }
        if (msg.method === "tools/call") {
          pending = msg.id;
          send({id: msg.id, method: "ping", params: {}});
          send({id: "srv-2", method: "roots/list"});
        }
        if (msg.method === undefined) {
          replies.push(msg);
          if (replies.length === 1) send({id: pending, result: {tools: [{name: "echo"}]}});
          if (replies.length === 3) send({id: pending, result: {
            content: [], structuredContent: {replies}
          }});
        }
      });
    `;
    const client = createStdioExternalMcpClient({
      transport: "stdio",
      serverId: "echo",
      displayName: "Echo",
      command: process.execPath,
      args: ["-e", script],
      timeoutMs: 1500,
    });
    try {
      expect((await client.connect()).ok).toBe(true);
      expect(await client.listTools()).toMatchObject({
        ok: true,
        value: [{ name: "echo" }],
      });
      const call = await client.callTool({ name: "echo", arguments: {} });
      expect(call.ok && call.value.structuredContent).toEqual({
        replies: [
          { jsonrpc: "2.0", id: "srv-1", result: {} },
          { jsonrpc: "2.0", id: 3, result: {} },
          {
            jsonrpc: "2.0",
            id: "srv-2",
            error: { code: -32601, message: "Method not found" },
          },
        ],
      });
    } finally {
      await client.close();
    }
  });

  test("missing executable settles registry connection and cleanup", async () => {
    const registry = createExternalMcpRegistry({
      credentialStore: createInMemoryCredentialStore(),
    });
    const serverId = "missing";
    expect(
      registry.registerServer({
        serverId,
        transport: "stdio",
        displayName: "Missing",
        command: "/nonexistent/cominutes-fixture-mcp",
        args: [],
        timeoutMs: 100,
        killGraceMs: 20,
      }).ok,
    ).toBe(true);
    const result = await registry.connect(serverId);
    expect(result).toMatchObject({
      ok: false,
      error: { kind: "client-error", cause: { kind: "spawn-failed" } },
    });
    expect(registry.getServerStatus(serverId)?.state).toBe("Error");
    await registry.closeAll();
    expect(registry.getServerStatus(serverId)?.state).toBe("Disconnected");
  }, 750);

  test("spawns live stdio MCP server, discovers tools with fail-closed risk, strips ambient env secrets, and reaps cleanly on close", async () => {
    process.env["COMINUTES_TEST_AMBIENT_SECRET"] = "ambient_secret_must_strip";

    const client = createStdioExternalMcpClient({
      transport: "stdio",
      serverId: "srv-stdio-notes",
      displayName: "Notes Stdio MCP",
      command: process.execPath,
      args: ["-e", STDIO_MCP_FIXTURE_SCRIPT],
      timeoutMs: 3_000,
    });

    try {
      const initRes = await client.connect();
      expect(initRes.ok).toBe(true);
      if (!initRes.ok) return;
      expect(initRes.value.serverInfo.name).toBe("synthetic-stdio-mcp");

      const toolsRes = await client.listTools();
      expect(toolsRes.ok).toBe(true);
      if (!toolsRes.ok) return;

      const byName = new Map(
        toolsRes.value.map((tool) => [tool.name, tool.riskLevel] as const),
      );
      expect(byName.get("read_notes")).toBe("read");
      expect(byName.get("delete_note")).toBe("write");

      const callRes = await client.callTool({
        name: "read_notes",
        arguments: { id: "rec-42" },
      });
      expect(callRes.ok).toBe(true);
      if (!callRes.ok) return;
      expect(callRes.value.content).toEqual([
        { type: "text", text: "note:rec-42" },
      ]);

      const envCheck = await client.callTool({
        name: "inspect_env",
        arguments: { key: "COMINUTES_TEST_AMBIENT_SECRET" },
      });
      expect(envCheck.ok).toBe(true);
      if (!envCheck.ok) return;
      expect(envCheck.value.content).toEqual([
        { type: "text", text: "ABSENT" },
      ]);
    } finally {
      await client.close();
    }

    const allowlistedClient = createStdioExternalMcpClient({
      transport: "stdio",
      serverId: "srv-stdio-allowlisted",
      displayName: "Allowlisted Stdio MCP",
      command: process.execPath,
      args: ["-e", STDIO_MCP_FIXTURE_SCRIPT],
      envAllowlist: ["COMINUTES_TEST_AMBIENT_SECRET"],
      timeoutMs: 3_000,
    });
    try {
      const initRes = await allowlistedClient.connect();
      expect(initRes.ok).toBe(true);
      const envCheck = await allowlistedClient.callTool({
        name: "inspect_env",
        arguments: { key: "COMINUTES_TEST_AMBIENT_SECRET" },
      });
      expect(envCheck.ok).toBe(true);
      if (!envCheck.ok) return;
      expect(envCheck.value.content).toEqual([
        { type: "text", text: "ambient_secret_must_strip" },
      ]);
    } finally {
      await allowlistedClient.close();
    }
  });

  test("enforces maxFrameBytes, per-request timeout, AbortSignal and clean crash handling", async () => {
    const cappedClient = createStdioExternalMcpClient({
      transport: "stdio",
      serverId: "srv-stdio-capped",
      displayName: "Capped Stdio MCP",
      command: process.execPath,
      args: ["-e", STDIO_MCP_FIXTURE_SCRIPT],
      maxFrameBytes: 4_096,
      timeoutMs: 3_000,
    });
    try {
      const initRes = await cappedClient.connect();
      expect(initRes.ok).toBe(true);
      const hugeRes = await cappedClient.callTool({
        name: "huge_frame",
        arguments: {},
      });
      expect(hugeRes.ok).toBe(false);
      if (!hugeRes.ok) {
        expect(hugeRes.error.kind).toBe("frame-too-large");
      }
    } finally {
      await cappedClient.close();
    }

    const timedClient = createStdioExternalMcpClient({
      transport: "stdio",
      serverId: "srv-stdio-timed",
      displayName: "Timed Stdio MCP",
      command: process.execPath,
      args: ["-e", STDIO_MCP_FIXTURE_SCRIPT],
      timeoutMs: 3_000,
    });
    try {
      const initRes = await timedClient.connect();
      expect(initRes.ok).toBe(true);

      const timeoutRes = await timedClient.callTool({
        name: "slow_tool",
        arguments: {},
        timeoutMs: 40,
      });
      expect(timeoutRes.ok).toBe(false);
      if (!timeoutRes.ok) {
        expect(timeoutRes.error.kind).toBe("request-timeout");
      }

      const ac = new AbortController();
      const abortPromise = timedClient.callTool({
        name: "slow_tool",
        arguments: {},
        signal: ac.signal,
      });
      ac.abort();
      const abortRes = await abortPromise;
      expect(abortRes.ok).toBe(false);
      if (!abortRes.ok) {
        expect(abortRes.error.kind).toBe("request-aborted");
      }
    } finally {
      await timedClient.close();
    }

    const crashingClient = createStdioExternalMcpClient({
      transport: "stdio",
      serverId: "srv-stdio-crash",
      displayName: "Crashing Stdio MCP",
      command: process.execPath,
      args: ["-e", "process.exit(1);"],
      timeoutMs: 2_000,
    });
    try {
      const crashInit = await crashingClient.connect();
      expect(crashInit.ok).toBe(false);
      if (!crashInit.ok) {
        expect(crashInit.error.kind).toBe("process-exited");
      }
    } finally {
      await crashingClient.close();
    }
  });
});
