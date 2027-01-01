import { Schema } from "effect";

export const RUNTIME_PACKAGE = "@cominutes/runtime" as const;

export type RuntimeHost = "bun" | "electron" | "expo";

export const PackageNameSchema = Schema.String;
