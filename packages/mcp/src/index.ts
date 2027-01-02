import { Schema } from "effect";

export const MCP_PACKAGE = "@cominutes/mcp" as const;

export function mcpDefaultScope(): "vault:read" {
  return "vault:read";
}

export const PackageNameSchema = Schema.String;

export * from "./client/index";
export * from "./guard/index";
