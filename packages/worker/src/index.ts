import { Schema } from "effect";

export const WORKER_PACKAGE = "@cominutes/worker" as const;

export type WorkerLocality = "local" | "cloud";

export function workerShellLocality(): WorkerLocality {
  return "local";
}

export const PackageNameSchema = Schema.String;
