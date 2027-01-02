import { Schema } from "effect";
import type { HubRole } from "./lifecycle/index";

export const HUB_PACKAGE = "@cominutes/hub" as const;

export function hubShellRole(): HubRole {
  return "ClientOnly";
}

export const PackageNameSchema = Schema.String;

export * from "./auth/index";
export * from "./lifecycle/index";
export * from "./pairing/index";
export * from "./server/index";
export * from "./transport/index";
