import { err, ok, type Result } from "@cominutes/core";
import type { ListenerHandleId } from "../lifecycle/index";
import type {
  BoundListener,
  HubListenerError,
  HubListenerFactory,
  HubRequestHandler,
  HubRoute,
} from "../transport/index";

const DEFAULT_MAX_BODY_BYTES = 64 * 1024 * 1024;

export type BunHttpTlsConfig = {
  readonly cert: string | Uint8Array;
  readonly key: string | Uint8Array;
  readonly ca?: string | Uint8Array | undefined;
};

export type BunHttpListenerOptions = {
  readonly id: ListenerHandleId;
  readonly route: HubRoute;
  readonly hostname: string;
  readonly port: number;
  readonly tls?: BunHttpTlsConfig | undefined;
  readonly maxBodyBytes?: number | undefined;
};

function normalizeHeaders(headers: Headers): Readonly<Record<string, string>> {
  const out: Record<string, string> = {};
  headers.forEach((value, key) => {
    out[key.toLowerCase()] = value;
  });
  return out;
}

async function readBoundedBody(
  request: Request,
  maxBodyBytes: number,
): Promise<Result<Uint8Array, "payload-too-large" | "read-error">> {
  const contentLength = request.headers.get("content-length");
  if (contentLength !== null) {
    const trimmed = contentLength.trim();
    if (/^\d+$/.test(trimmed)) {
      const parsed = Number(trimmed);
      if (!Number.isSafeInteger(parsed) || parsed > maxBodyBytes) {
        if (request.body !== null) {
          await request.body.cancel().catch(() => undefined);
        }
        return err("payload-too-large");
      }
    }
  }
  if (request.body === null) {
    return ok(new Uint8Array());
  }
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) {
        break;
      }
      const chunk = next.value;
      if (chunk.byteLength === 0) {
        continue;
      }
      totalBytes += chunk.byteLength;
      if (totalBytes > maxBodyBytes) {
        await reader.cancel().catch(() => undefined);
        return err("payload-too-large");
      }
      chunks.push(chunk);
    }
  } catch {
    await reader.cancel().catch(() => undefined);
    return err("read-error");
  } finally {
    reader.releaseLock();
  }
  if (chunks.length === 0) {
    return ok(new Uint8Array());
  }
  if (chunks.length === 1) {
    const first = chunks[0];
    return ok(first !== undefined ? first : new Uint8Array());
  }
  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return ok(merged);
}

export function createBunHttpListenerFactory(
  options: BunHttpListenerOptions,
): HubListenerFactory {
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;

  return {
    id: options.id,
    route: options.route,

    async start(
      handler: HubRequestHandler,
    ): Promise<Result<BoundListener, HubListenerError>> {
      let activeFetches = 0;
      let idleWaiters: Array<() => void> = [];

      const onFetchDone = (): void => {
        activeFetches = Math.max(0, activeFetches - 1);
        if (activeFetches === 0 && idleWaiters.length > 0) {
          const waiters = idleWaiters;
          idleWaiters = [];
          for (const resolve of waiters) resolve();
        }
      };

      let server: ReturnType<typeof Bun.serve>;
      try {
        server = Bun.serve({
          hostname: options.hostname,
          port: options.port,
          ...(options.tls !== undefined ? { tls: options.tls } : {}),
          async fetch(req: Request): Promise<Response> {
            activeFetches += 1;
            try {
              const bodyRes = await readBoundedBody(req, maxBodyBytes);
              if (!bodyRes.ok) {
                switch (bodyRes.error) {
                  case "payload-too-large":
                    return new Response(
                      JSON.stringify({
                        error: {
                          code: "payload-too-large",
                          message: "Request body exceeds maximum size",
                        },
                      }),
                      {
                        status: 413,
                        headers: {
                          "content-type": "application/json; charset=utf-8",
                          connection: "close",
                        },
                      },
                    );
                  case "read-error":
                    return new Response(
                      JSON.stringify({
                        error: {
                          code: "read-error",
                          message: "Request body rejected",
                        },
                      }),
                      {
                        status: 400,
                        headers: {
                          "content-type": "application/json; charset=utf-8",
                          connection: "close",
                        },
                      },
                    );
                  default: {
                    const exhaustive: never = bodyRes.error;
                    return exhaustive;
                  }
                }
              }
              const url = new URL(req.url);
              const path = `${url.pathname}${url.search}`;
              const response = await handler({
                method: req.method,
                path,
                headers: normalizeHeaders(req.headers),
                body: bodyRes.value,
                route: options.route,
              });
              const responseBody =
                typeof response.body === "string"
                  ? response.body
                  : Buffer.from(response.body);
              return new Response(responseBody, {
                status: response.status,
                ...(response.headers !== undefined
                  ? { headers: response.headers }
                  : {}),
              });
            } finally {
              onFetchDone();
            }
          },
        });
      } catch (cause) {
        return err({
          kind: "bind-failed",
          listenerId: options.id,
          address: options.hostname,
          port: options.port,
          message: cause instanceof Error ? cause.message : String(cause),
        });
      }

      const boundPort = server.port ?? options.port;
      const boundHost = server.hostname ?? options.hostname;
      let closed = false;
      let closingPromise: Promise<void> | undefined;

      return ok({
        id: options.id,
        route: options.route,
        address: boundHost,
        port: boundPort,
        async close(force = false): Promise<void> {
          if (closed) return;
          if (closingPromise !== undefined) {
            return closingPromise;
          }
          const runClose = async (): Promise<void> => {
            if (!force && activeFetches > 0) {
              await new Promise<void>((resolve) => {
                let done = false;
                const finish = (): void => {
                  if (done) return;
                  done = true;
                  clearTimeout(timer);
                  resolve();
                };
                const timer = setTimeout(finish, 500);
                idleWaiters.push(finish);
              });
            }
            if (!force) {
              await new Promise<void>((resolve) => {
                setTimeout(resolve, 0);
              });
            }
            await server.stop(true);
            closed = true;
          };
          closingPromise = runClose();
          try {
            await closingPromise;
          } finally {
            closingPromise = undefined;
          }
        },
      });
    },
  };
}
