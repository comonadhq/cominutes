import { Schema } from "effect";

export const RUNTIME_PACKAGE = "@cominutes/runtime" as const;

export type RuntimeHost = "bun" | "electron" | "expo";

export const PackageNameSchema = Schema.String;

export { createBunBlobFsAdapter } from "./bun-fs";
export {
  createNodeCommandRunner,
  type NodeCommandRunnerOptions,
  type RuntimeCommandRequest,
  type RuntimeCommandResponse,
} from "./command-runner";
export {
  createNodeCryptoAdapter,
  type Ed25519KeyPair,
  type NodeCryptoAdapter,
} from "./crypto";
