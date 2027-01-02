import { request as httpRequest, type ClientRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { err, ok, redactErrorMessage, type Result } from "@cominutes/core";

export type McpHttpRequest = {
  readonly url: string;
  readonly method: "GET" | "POST" | "DELETE";
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: string | undefined;
  readonly onHeaders?:
    ((headers: McpHttpResponse["headers"]) => void) | undefined;
  readonly onEventStreamChunk?: ((text: string) => boolean) | undefined;
  readonly timeoutMs: number;
  readonly maxResponseBytes: number;
  readonly signal?: AbortSignal | undefined;
};

export type McpHttpResponse = {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly bodyText: string;
};

export type McpHttpTransportError =
  | { readonly kind: "response-too-large"; readonly message: string }
  | { readonly kind: "request-timeout"; readonly message: string }
  | { readonly kind: "request-aborted"; readonly message: string }
  | { readonly kind: "transport-error"; readonly message: string };

export type McpHttpTransport = (
  request: McpHttpRequest,
) => Promise<Result<McpHttpResponse, McpHttpTransportError>>;

const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const HEADER_VALUE = /^[\t\x20-\x7e]*$/;

function normalizeHeaders(
  raw: Readonly<Record<string, string | string[] | undefined>>,
): Readonly<Record<string, string>> {
  const out: Record<string, string> = Object.create(null);
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    out[lower] = Array.isArray(value) ? value.join(", ") : value;
  }
  return out;
}

export const defaultMcpHttpTransport: McpHttpTransport = (
  request: McpHttpRequest,
): Promise<Result<McpHttpResponse, McpHttpTransportError>> => {
  if (request.signal?.aborted === true) {
    return Promise.resolve(
      err({
        kind: "request-aborted",
        message: "HTTP request aborted before send",
      }),
    );
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(request.url);
  } catch {
    return Promise.resolve(
      err({
        kind: "transport-error",
        message: "Malformed HTTP request URL",
      }),
    );
  }

  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    return Promise.resolve(
      err({
        kind: "transport-error",
        message: "Unsupported HTTP protocol",
      }),
    );
  }

  const transport =
    parsedUrl.protocol === "https:" ? httpsRequest : httpRequest;
  const timeoutMs = Math.max(1, request.timeoutMs);
  const maxResponseBytes = Math.max(1, request.maxResponseBytes);

  return new Promise<Result<McpHttpResponse, McpHttpTransportError>>(
    (resolve) => {
      let settled = false;

      const finish = (
        result: Result<McpHttpResponse, McpHttpTransportError>,
      ): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (request.signal !== undefined) {
          request.signal.removeEventListener("abort", onAbort);
        }
        resolve(result);
      };

      let req: ClientRequest;
      try {
        const headers = { ...request.headers };
        for (const [name, value] of Object.entries(headers)) {
          if (!HEADER_NAME.test(name) || !HEADER_VALUE.test(value)) {
            resolve(
              err({
                kind: "transport-error",
                message: "Invalid HTTP request header",
              }),
            );
            return;
          }
        }
        req = transport(parsedUrl.toString(), {
          method: request.method,
          headers,
        });
      } catch {
        resolve(
          err({
            kind: "transport-error",
            message: "HTTP request construction failed",
          }),
        );
        return;
      }

      req.on("response", (res) => {
        const status = res.statusCode ?? 0;
        const headers = normalizeHeaders(res.headers);

        if (status >= 300 && status < 400) {
          res.resume();
          req.destroy();
          finish(
            err({
              kind: "transport-error",
              message: "HTTP redirects are forbidden",
            }),
          );
          return;
        }

        const declaredLength = headers["content-length"];
        if (declaredLength !== undefined) {
          const parsedLength = Number(declaredLength);
          if (
            Number.isFinite(parsedLength) &&
            parsedLength > maxResponseBytes
          ) {
            res.destroy();
            req.destroy();
            finish(
              err({
                kind: "response-too-large",
                message: `HTTP response exceeded ${maxResponseBytes} bytes`,
              }),
            );
            return;
          }
        }

        const successful = status >= 200 && status < 300;
        if (successful) request.onHeaders?.(headers);
        const consume =
          successful &&
          headers["content-type"]?.toLowerCase().includes("text/event-stream")
            ? request.onEventStreamChunk
            : undefined;
        const decoder = new TextDecoder();
        const chunks: Buffer[] = [];
        let totalBytes = 0;

        res.on("data", (chunk: Buffer) => {
          if (settled) return;
          totalBytes += chunk.byteLength;
          if (totalBytes > maxResponseBytes) {
            res.destroy();
            req.destroy();
            finish(
              err({
                kind: "response-too-large",
                message: `HTTP response stream exceeded ${maxResponseBytes} bytes`,
              }),
            );
            return;
          }
          if (consume === undefined) {
            chunks.push(chunk);
          } else if (consume(decoder.decode(chunk, { stream: true }))) {
            finish(ok({ status, headers, bodyText: "" }));
            res.destroy();
            req.destroy();
          }
        });

        res.on("end", () => {
          finish(
            ok({
              status,
              headers,
              bodyText: Buffer.concat(chunks).toString("utf8"),
            }),
          );
        });

        res.on("error", (cause) => {
          finish(
            err({
              kind: "transport-error",
              message: redactErrorMessage(
                `HTTP response stream failed: ${cause.message}`,
              ),
            }),
          );
        });
      });

      const onAbort = (): void => {
        req.destroy();
        finish(
          err({
            kind: "request-aborted",
            message: "HTTP request aborted by signal",
          }),
        );
      };

      const timer = setTimeout(() => {
        req.destroy();
        finish(
          err({
            kind: "request-timeout",
            message: `HTTP request timed out after ${timeoutMs}ms`,
          }),
        );
      }, timeoutMs);

      if (request.signal !== undefined) {
        request.signal.addEventListener("abort", onAbort, { once: true });
      }

      req.on("error", (cause) => {
        finish(
          err({
            kind: "transport-error",
            message: redactErrorMessage(
              `HTTP transport failure: ${cause.message}`,
            ),
          }),
        );
      });

      try {
        req.end(request.body);
      } catch {
        finish(
          err({ kind: "transport-error", message: "HTTP request send failed" }),
        );
        req.destroy();
      }
    },
  );
};
