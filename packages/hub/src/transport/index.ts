import { err, ok, type Result } from "@cominutes/core";
import type { ListenerHandleId } from "../lifecycle/index";

export const HUB_ROUTES = [
  "loopback",
  "lan_mdns",
  "tailscale",
  "cloudflare_tunnel",
  "lan_p2p",
] as const;

export type HubRoute = (typeof HUB_ROUTES)[number];

export const HUB_ROUTE_HEADER = "x-cominutes-route" as const;

export type TransportError = {
  readonly kind: "invalid-route";
  readonly value: unknown;
};

export function parseHubRoute(
  input: unknown,
): Result<HubRoute, TransportError> {
  switch (input) {
    case "loopback":
    case "lan_mdns":
    case "tailscale":
    case "cloudflare_tunnel":
    case "lan_p2p":
      return ok(input);
    default:
      return err({ kind: "invalid-route", value: input });
  }
}

export const HUB_HTTP_METHODS = ["GET", "POST", "PUT", "DELETE"] as const;

export type HubHttpMethod = (typeof HUB_HTTP_METHODS)[number];

export function parseHubHttpMethod(input: unknown): HubHttpMethod | undefined {
  if (typeof input !== "string") return undefined;
  switch (input.toUpperCase()) {
    case "GET":
      return "GET";
    case "POST":
      return "POST";
    case "PUT":
      return "PUT";
    case "DELETE":
      return "DELETE";
    default:
      return undefined;
  }
}

export type HubHttpRequest = {
  readonly method: string;
  readonly path: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Uint8Array;
  readonly route: HubRoute;
};

export type HubHttpResponse = {
  readonly status: number;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly body: Uint8Array | string;
};

export type HubRequestHandler = (
  request: HubHttpRequest,
) => Promise<HubHttpResponse>;

export type HubListenerError =
  | {
      readonly kind: "bind-failed";
      readonly listenerId: ListenerHandleId;
      readonly address: string;
      readonly port: number;
      readonly message: string;
    }
  | {
      readonly kind: "tls-config-error";
      readonly listenerId: ListenerHandleId;
      readonly message: string;
    };

export type BoundListener = {
  readonly id: ListenerHandleId;
  readonly route: HubRoute;
  readonly address: string;
  readonly port: number;
  readonly close: (force?: boolean) => Promise<void>;
};

export type HubListenerFactory = {
  readonly id: ListenerHandleId;
  readonly route: HubRoute;
  readonly start: (
    handler: HubRequestHandler,
  ) => Promise<Result<BoundListener, HubListenerError>>;
};
