import {
  createServer as createHttpServer,
  type IncomingMessage,
  type Server as HttpServer,
  type ServerResponse,
} from "node:http";
import {
  createServer as createHttpsServer,
  type Server as HttpsServer,
} from "node:https";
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

export type NodeHttpTlsConfig = {
  readonly cert: string | Uint8Array;
  readonly key: string | Uint8Array;
  readonly ca?: string | Uint8Array | undefined;
};

export type NodeHttpListenerOptions = {
  readonly id: ListenerHandleId;
  readonly route: HubRoute;
  readonly hostname: string;
  readonly port: number;
  readonly tls?: NodeHttpTlsConfig | undefined;
  readonly maxBodyBytes?: number | undefined;
};

function normalizeHeaders(
  raw: IncomingMessage["headers"],
): Readonly<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === "string") {
      out[key.toLowerCase()] = value;
    } else if (Array.isArray(value)) {
      out[key.toLowerCase()] = value.join(", ");
    }
  }
  return out;
}

function readRequestBody(
  req: IncomingMessage,
  maxBytes: number,
): Promise<Result<Uint8Array, "payload-too-large" | "read-error">> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    req.on("data", (chunk: Buffer | string) => {
      if (settled) return;
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      total += buf.byteLength;
      if (total > maxBytes) {
        settled = true;
        resolve(err("payload-too-large"));
        req.resume();
        return;
      }
      chunks.push(buf);
    });

    req.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(ok(new Uint8Array(Buffer.concat(chunks, total))));
    });

    req.on("error", () => {
      if (settled) return;
      settled = true;
      resolve(err("read-error"));
    });
  });
}

function writeResponse(
  res: ServerResponse,
  status: number,
  headers: Readonly<Record<string, string>> | undefined,
  body: Uint8Array | string,
): Promise<void> {
  const payload =
    typeof body === "string" ? Buffer.from(body, "utf8") : Buffer.from(body);
  const outHeaders: Record<string, string> = {
    ...headers,
    "content-length": String(payload.byteLength),
  };
  return new Promise<void>((resolve) => {
    let settled = false;
    const done = (): void => {
      if (settled) return;
      settled = true;
      resolve();
    };
    res.once("finish", done);
    res.once("close", done);
    res.writeHead(status, outHeaders);
    res.end(payload, done);
  });
}

export function createNodeHttpListenerFactory(
  options: NodeHttpListenerOptions,
): HubListenerFactory {
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;

  return {
    id: options.id,
    route: options.route,

    async start(
      handler: HubRequestHandler,
    ): Promise<Result<BoundListener, HubListenerError>> {
      let activeResponses = 0;
      let idleWaiters: Array<() => void> = [];

      const onResponseDone = (): void => {
        activeResponses = Math.max(0, activeResponses - 1);
        if (activeResponses === 0 && idleWaiters.length > 0) {
          const waiters = idleWaiters;
          idleWaiters = [];
          for (const resolve of waiters) resolve();
        }
      };

      const requestListener = (
        req: IncomingMessage,
        res: ServerResponse,
      ): void => {
        activeResponses += 1;
        void (async () => {
          try {
            const bodyRes = await readRequestBody(req, maxBodyBytes);
            if (!bodyRes.ok) {
              const status = bodyRes.error === "payload-too-large" ? 413 : 400;
              await writeResponse(
                res,
                status,
                { "content-type": "application/json; charset=utf-8" },
                JSON.stringify({
                  error: {
                    code: bodyRes.error,
                    message: "Request body rejected",
                  },
                }),
              );
              return;
            }
            const response = await handler({
              method: req.method ?? "GET",
              path: req.url ?? "/",
              headers: normalizeHeaders(req.headers),
              body: bodyRes.value,
              route: options.route,
            });
            await writeResponse(
              res,
              response.status,
              response.headers,
              response.body,
            );
          } catch {
            if (!res.headersSent) {
              await writeResponse(
                res,
                500,
                { "content-type": "application/json; charset=utf-8" },
                JSON.stringify({
                  error: {
                    code: "internal-error",
                    message: "Unhandled hub request error",
                  },
                }),
              );
            }
          } finally {
            onResponseDone();
          }
        })();
      };

      let server: HttpServer | HttpsServer;
      try {
        if (options.tls !== undefined) {
          server = createHttpsServer(
            {
              cert:
                typeof options.tls.cert === "string"
                  ? options.tls.cert
                  : Buffer.from(options.tls.cert),
              key:
                typeof options.tls.key === "string"
                  ? options.tls.key
                  : Buffer.from(options.tls.key),
              ...(options.tls.ca !== undefined
                ? {
                    ca:
                      typeof options.tls.ca === "string"
                        ? options.tls.ca
                        : Buffer.from(options.tls.ca),
                  }
                : {}),
            },
            requestListener,
          );
        } else {
          server = createHttpServer(requestListener);
        }
      } catch (cause) {
        return err({
          kind: "tls-config-error",
          listenerId: options.id,
          message: cause instanceof Error ? cause.message : String(cause),
        });
      }

      const bound = await new Promise<
        Result<
          { readonly address: string; readonly port: number },
          HubListenerError
        >
      >((resolve) => {
        const onError = (cause: Error): void => {
          server.off("listening", onListening);
          resolve(
            err({
              kind: "bind-failed",
              listenerId: options.id,
              address: options.hostname,
              port: options.port,
              message: cause.message,
            }),
          );
        };
        const onListening = (): void => {
          server.off("error", onError);
          const addr = server.address();
          if (addr === null || typeof addr === "string") {
            resolve(ok({ address: options.hostname, port: options.port }));
            return;
          }
          resolve(ok({ address: addr.address, port: addr.port }));
        };
        server.once("error", onError);
        server.once("listening", onListening);
        server.listen(options.port, options.hostname);
      });

      if (!bound.ok) {
        try {
          server.close();
        } catch {
          return bound;
        }
        return bound;
      }

      let closed = false;
      let closingPromise: Promise<void> | undefined;
      return ok({
        id: options.id,
        route: options.route,
        address: bound.value.address,
        port: bound.value.port,
        async close(force = false): Promise<void> {
          if (closed) return;
          if (closingPromise !== undefined) {
            return closingPromise;
          }
          const runClose = async (): Promise<void> => {
            if (!force && activeResponses > 0) {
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
            await new Promise<void>((resolve, reject) => {
              let settled = false;
              const finish = (closeErr?: Error): void => {
                if (settled) return;
                settled = true;
                if (closeErr !== undefined) {
                  reject(closeErr);
                } else {
                  resolve();
                }
              };
              server.close(finish);
              if (
                !settled &&
                typeof server.closeAllConnections === "function"
              ) {
                server.closeAllConnections();
              }
            });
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
