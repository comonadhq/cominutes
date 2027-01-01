export const CONTRACTS_PACKAGE = "@cominutes/contracts" as const;

export type WireVisibility =
  "LocalOnly" | "HubMcpOnly" | "CloudMirrorEncrypted" | "CloudMirrorPlaintext";
