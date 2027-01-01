import { Schema } from "effect";

export const SYNC_PACKAGE = "@cominutes/sync" as const;

export const PackageNameSchema = Schema.String;
