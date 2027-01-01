import { Schema } from "effect";

export const HUB_PACKAGE = "@cominutes/hub" as const;

export type HubRole =
  "ClientOnly" | "HubStarting" | "HubActive" | "HubDraining";

export function hubShellRole(): HubRole {
  return "ClientOnly";
}

export const PackageNameSchema = Schema.String;
