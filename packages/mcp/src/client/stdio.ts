import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { err, ok, redactErrorMessage, type Result } from "@cominutes/core";
import {
  DEFAULT_MCP_MAX_FRAME_BYTES,
  DEFAULT_MCP_REQUEST_TIMEOUT_MS,
  MAX_TOOLS_LIST_PAGES,
  MCP_PROTOCOL_VERSION,
  parseInitializeResult,
  parseJsonRpcMessage,
  parseToolCallResult,
  parseToolsListPage,
  serverRequestReply,
  type CallExternalMcpToolInput,
  type ExternalMcpClientError,
  type ExternalMcpToolDefinition,
  type ExternalMcpTransportClient,
  type StdioExternalMcpServerConfig,
} from "./types";

const BASE_SAFE_ENV_KEYS: readonly string[] = [
  "PATH",
  "HOME",
  "USER",
  "LANG",
  "LC_ALL",
  "TMPDIR",
  "TERM",
  "SYSTEMROOT",
];

const DEFAULT_KILL_GRACE_MS = 500;
const MAX_STDERR_BYTES = 64 * 1024;

type PendingRpc = {
  readonly resolve: (result: Result<unknown, ExternalMcpClientError>) => void;
  readonly cleanup: () => void;
};

function buildSafeChildEnv(
  config: StdioExternalMcpServerConfig,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    NODE_ENV: process.env["NODE_ENV"] ?? "production",
  };
  const allowed = new Set<string>(BASE_SAFE_ENV_KEYS);
  if (config.envAllowlist !== undefined) {
    for (const key of config.envAllowlist) {
      const trimmed = key.trim();
      if (trimmed.length > 0) {
        allowed.add(trimmed);
      }
    }
  }
  for (const key of allowed) {
    const val = process.env[key];
    if (val !== undefined) {
      env[key] = val;
    }
  }
  if (config.extraEnv !== undefined) {
    for (const [key, val] of Object.entries(config.extraEnv)) {
      env[key] = val;
    }
  }
  return env;
}

export function createStdioExternalMcpClient(
  config: StdioExternalMcpServerConfig,
): ExternalMcpTransportClient {
  const defaultTimeoutMs = Math.max(
    1,
    config.timeoutMs ?? DEFAULT_MCP_REQUEST_TIMEOUT_MS,
  );
  const maxFrameBytes = Math.max(
    256,
    config.maxFrameBytes ?? DEFAULT_MCP_MAX_FRAME_BYTES,
  );
  const killGraceMs = Math.max(20, config.killGraceMs ?? DEFAULT_KILL_GRACE_MS);

  let child: ChildProcessWithoutNullStreams | undefined;
  let connected = false;
  let closed = false;
  let exited = false;
  let nextRequestId = 1;
  let exitPromise: Promise<void> | undefined;
  let stdoutLineBuffer: Buffer = Buffer.alloc(0);
  let stderrBytes = 0;

  const pending = new Map<number, PendingRpc>();

  function failAllPending(error: ExternalMcpClientError): void {
    const entries = Array.from(pending.entries());
    pending.clear();
    for (const [, waiter] of entries) {
      waiter.cleanup();
      waiter.resolve(err(error));
    }
  }

  function terminateSubprocess(): Promise<void> {
    const proc = child;
    if (proc === undefined || exited || proc.pid === undefined) {
      return Promise.resolve();
    }
    try {
      proc.stdin.end();
      proc.stdin.destroy();
    } catch {
      void 0;
    }
    try {
      proc.kill("SIGTERM");
    } catch {
      return exitPromise ?? Promise.resolve();
    }
    const waitExit = exitPromise ?? Promise.resolve();
    return new Promise<void>((resolve) => {
      let settled = false;
      const done = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(forceTimer);
        resolve();
      };
      const forceTimer = setTimeout(() => {
        if (!exited) {
          try {
            proc.kill("SIGKILL");
          } catch {
            void 0;
          }
        }
        done();
      }, killGraceMs);
      void waitExit.then(done, done);
    });
  }

  function handleStdoutFrame(lineBuffer: Buffer): void {
    const rawText = lineBuffer.toString("utf8").replace(/\r$/, "").trim();
    if (rawText.length === 0) return;
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawText);
    } catch {
      failAllPending({
        kind: "invalid-response",
        message: "Stdio MCP server emitted malformed JSON frame",
      });
      return;
    }
    const rpcRes = parseJsonRpcMessage(parsedJson);
    if (!rpcRes.ok) {
      failAllPending(rpcRes.error);
      return;
    }
    const msg = rpcRes.value;
    switch (msg.kind) {
      case "notification":
        return;
      case "server-request":
        writeLine(serverRequestReply(msg));
        return;
      case "response": {
        const waiter = pending.get(msg.id);
        if (waiter === undefined) return;
        pending.delete(msg.id);
        waiter.cleanup();
        waiter.resolve(msg.outcome);
        return;
      }
      default: {
        const exhaustive: never = msg;
        return exhaustive;
      }
    }
  }

  function onStdoutChunk(chunk: Buffer): void {
    let cursor = 0;
    while (cursor < chunk.byteLength) {
      const nlIndex = chunk.indexOf(0x0a, cursor);
      if (nlIndex === -1) {
        const remaining = chunk.subarray(cursor);
        if (
          stdoutLineBuffer.byteLength + remaining.byteLength >
          maxFrameBytes
        ) {
          stdoutLineBuffer = Buffer.alloc(0);
          const overflowError: ExternalMcpClientError = {
            kind: "frame-too-large",
            message: `Stdio MCP response frame exceeded ${maxFrameBytes} bytes`,
          };
          failAllPending(overflowError);
          connected = false;
          closed = true;
          void terminateSubprocess();
          return;
        }
        stdoutLineBuffer = Buffer.concat([stdoutLineBuffer, remaining]);
        return;
      }
      const segment = chunk.subarray(cursor, nlIndex);
      if (stdoutLineBuffer.byteLength + segment.byteLength > maxFrameBytes) {
        stdoutLineBuffer = Buffer.alloc(0);
        const overflowError: ExternalMcpClientError = {
          kind: "frame-too-large",
          message: `Stdio MCP response frame exceeded ${maxFrameBytes} bytes`,
        };
        failAllPending(overflowError);
        connected = false;
        closed = true;
        void terminateSubprocess();
        return;
      }
      const frame =
        stdoutLineBuffer.byteLength > 0
          ? Buffer.concat([stdoutLineBuffer, segment])
          : segment;
      stdoutLineBuffer = Buffer.alloc(0);
      cursor = nlIndex + 1;
      handleStdoutFrame(frame);
    }
  }

  function writeLine(
    payload: Record<string, unknown>,
  ): Result<void, ExternalMcpClientError> {
    const proc = child;
    if (proc === undefined || exited || closed) {
      return err({
        kind: "not-connected",
        message: "Stdio MCP process is not running",
      });
    }
    if (proc.stdin.destroyed || !proc.stdin.writable) {
      return err({
        kind: "stdin-write-failed",
        message: "Stdio MCP stdin stream is closed",
      });
    }
    try {
      proc.stdin.write(`${JSON.stringify(payload)}\n`);
      return ok(undefined);
    } catch (cause) {
      const msg = cause instanceof Error ? cause.message : String(cause);
      return err({
        kind: "stdin-write-failed",
        message: redactErrorMessage(`Stdio MCP stdin write failed: ${msg}`),
      });
    }
  }

  function sendRequest(
    method: string,
    params: Readonly<Record<string, unknown>>,
    opts: {
      readonly signal?: AbortSignal | undefined;
      readonly timeoutMs?: number | undefined;
    } = {},
  ): Promise<Result<unknown, ExternalMcpClientError>> {
    if (opts.signal?.aborted === true) {
      return Promise.resolve(
        err({
          kind: "request-aborted",
          message: `Stdio MCP ${method} aborted before dispatch`,
        }),
      );
    }
    if (child === undefined || exited || closed) {
      return Promise.resolve(
        err({
          kind: "not-connected",
          message: "Stdio MCP server is not connected",
        }),
      );
    }

    const id = nextRequestId++;
    const timeoutMs = Math.max(1, opts.timeoutMs ?? defaultTimeoutMs);

    return new Promise<Result<unknown, ExternalMcpClientError>>((resolve) => {
      const onAbort = (): void => {
        if (!pending.delete(id)) return;
        cleanup();
        resolve(
          err({
            kind: "request-aborted",
            message: `Stdio MCP ${method} aborted by signal`,
          }),
        );
      };

      const timer = setTimeout(() => {
        if (!pending.delete(id)) return;
        cleanup();
        resolve(
          err({
            kind: "request-timeout",
            message: `Stdio MCP ${method} timed out after ${timeoutMs}ms`,
          }),
        );
      }, timeoutMs);

      const cleanup = (): void => {
        clearTimeout(timer);
        if (opts.signal !== undefined) {
          opts.signal.removeEventListener("abort", onAbort);
        }
      };

      if (opts.signal !== undefined) {
        opts.signal.addEventListener("abort", onAbort, { once: true });
      }

      pending.set(id, { resolve, cleanup });

      const written = writeLine({
        jsonrpc: "2.0",
        id,
        method,
        params,
      });
      if (!written.ok) {
        pending.delete(id);
        cleanup();
        resolve(written);
      }
    });
  }

  return {
    serverId: config.serverId,

    async connect(signal) {
      if (closed) {
        return err({
          kind: "already-closed",
          message: "Stdio MCP client is already closed",
        });
      }
      if (connected) {
        return err({
          kind: "transport-error",
          message: "Stdio MCP client is already connected",
        });
      }
      if (signal?.aborted === true) {
        return err({
          kind: "request-aborted",
          message: "Stdio MCP connect aborted before spawn",
        });
      }

      let spawned: ChildProcessWithoutNullStreams;
      try {
        spawned = spawn(config.command, [...config.args], {
          shell: false,
          cwd: config.cwd,
          env: buildSafeChildEnv(config),
          stdio: ["pipe", "pipe", "pipe"],
        });
      } catch (cause) {
        const msg = cause instanceof Error ? cause.message : String(cause);
        return err({
          kind: "spawn-failed",
          message: redactErrorMessage(`Stdio MCP spawn failed: ${msg}`),
        });
      }

      child = spawned;
      exited = false;
      stdoutLineBuffer = Buffer.alloc(0);
      stderrBytes = 0;

      exitPromise = new Promise<void>((resolve) => {
        const onEnded = (
          code: number | null,
          sig: NodeJS.Signals | null,
        ): void => {
          if (exited) return;
          exited = true;
          connected = false;
          failAllPending({
            kind: "process-exited",
            message: `Stdio MCP server exited (code=${String(code)}, signal=${String(sig)})`,
          });
          resolve();
        };
        spawned.on("error", (cause) => {
          exited = true;
          connected = false;
          failAllPending({
            kind: "spawn-failed",
            message: redactErrorMessage(
              `Stdio MCP process error: ${cause.message}`,
            ),
          });
          resolve();
        });
        spawned.once("exit", onEnded);
        spawned.once("close", onEnded);
      });

      spawned.stdin.on("error", (cause) => {
        failAllPending({
          kind: "stdin-write-failed",
          message: redactErrorMessage(
            `Stdio MCP stdin error: ${cause.message}`,
          ),
        });
      });

      spawned.stdout.on("data", (chunk: Buffer) => {
        onStdoutChunk(chunk);
      });

      spawned.stdout.on("error", (cause) => {
        failAllPending({
          kind: "transport-error",
          message: redactErrorMessage(
            `Stdio MCP stdout error: ${cause.message}`,
          ),
        });
      });

      spawned.stderr.on("data", (chunk: Buffer) => {
        stderrBytes += chunk.byteLength;
        if (stderrBytes > MAX_STDERR_BYTES) {
          stderrBytes = MAX_STDERR_BYTES;
        }
      });

      spawned.stderr.on("error", () => {
        void 0;
      });

      if (spawned.pid === undefined) {
        exited = true;
        return err({
          kind: "spawn-failed",
          message: "Stdio MCP process did not start",
        });
      }
      const initRpc = await sendRequest(
        "initialize",
        {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: {
            name: "cominutes-external-mcp",
            version: "0.1.0",
          },
        },
        { signal },
      );
      if (!initRpc.ok) {
        await terminateSubprocess();
        return initRpc;
      }

      const parsedInit = parseInitializeResult(initRpc.value);
      if (!parsedInit.ok) {
        await terminateSubprocess();
        return parsedInit;
      }

      const notifyRes = writeLine({
        jsonrpc: "2.0",
        method: "notifications/initialized",
        params: {},
      });
      if (!notifyRes.ok) {
        await terminateSubprocess();
        return notifyRes;
      }

      connected = true;
      return parsedInit;
    },

    async listTools(signal) {
      if (!connected || closed) {
        return err({
          kind: "not-connected",
          message: "Stdio MCP client must connect before listTools",
        });
      }
      const allTools: ExternalMcpToolDefinition[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < MAX_TOOLS_LIST_PAGES; page++) {
        const params: Record<string, unknown> =
          cursor === undefined ? {} : { cursor };
        const rpc = await sendRequest("tools/list", params, { signal });
        if (!rpc.ok) return rpc;
        const parsed = parseToolsListPage(rpc.value);
        if (!parsed.ok) return parsed;
        allTools.push(...parsed.value.tools);
        if (parsed.value.nextCursor === undefined) {
          return ok(allTools);
        }
        cursor = parsed.value.nextCursor;
      }
      return err({
        kind: "invalid-response",
        message: "Stdio MCP tools/list pagination exceeded maximum page limit",
      });
    },

    async callTool(input: CallExternalMcpToolInput) {
      if (!connected || closed) {
        return err({
          kind: "not-connected",
          message: "Stdio MCP client must connect before callTool",
        });
      }
      const rpc = await sendRequest(
        "tools/call",
        {
          name: input.name,
          arguments: input.arguments,
        },
        { signal: input.signal, timeoutMs: input.timeoutMs },
      );
      if (!rpc.ok) return rpc;
      return parseToolCallResult(rpc.value);
    },

    async close() {
      if (closed && exited) {
        return;
      }
      closed = true;
      connected = false;
      failAllPending({
        kind: "already-closed",
        message: "Stdio MCP client closed",
      });
      await terminateSubprocess();
    },
  };
}
