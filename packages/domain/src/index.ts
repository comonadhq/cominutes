import { Schema } from "effect";

export const DOMAIN_PACKAGE = "@cominutes/domain" as const;

export const PackageNameSchema = Schema.String;
