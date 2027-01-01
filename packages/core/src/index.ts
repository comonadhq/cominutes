import { Schema } from "effect";

export const MCP_VISIBILITIES = [
  "LocalOnly",
  "HubMcpOnly",
  "CloudMirrorEncrypted",
  "CloudMirrorPlaintext",
] as const;

export type McpVisibility = (typeof MCP_VISIBILITIES)[number];

export const DEFAULT_MCP_VISIBILITY: McpVisibility = "LocalOnly";

export const McpVisibilitySchema = Schema.Literals(MCP_VISIBILITIES);

export type Result<A, E> =
  | { readonly ok: true; readonly value: A }
  | { readonly ok: false; readonly error: E };

export function canCloudWorkerReceive(visibility: McpVisibility): boolean {
  switch (visibility) {
    case "LocalOnly":
    case "HubMcpOnly":
      return false;
    case "CloudMirrorEncrypted":
    case "CloudMirrorPlaintext":
      return true;
    default: {
      const exhaustive: never = visibility;
      return exhaustive;
    }
  }
}

export function canMirrorReceive(visibility: McpVisibility): boolean {
  switch (visibility) {
    case "LocalOnly":
    case "HubMcpOnly":
      return false;
    case "CloudMirrorEncrypted":
    case "CloudMirrorPlaintext":
      return true;
    default: {
      const exhaustive: never = visibility;
      return exhaustive;
    }
  }
}

export type FencingCommit<A> = {
  readonly currentToken: number;
  readonly presentedToken: number;
  readonly payload: A;
};

export function commitWithFencingToken<A>(
  input: FencingCommit<A>,
): Result<A, "stale-token"> {
  if (input.presentedToken !== input.currentToken) {
    return { ok: false, error: "stale-token" };
  }
  return { ok: true, value: input.payload };
}

export type HubState = {
  readonly designatedHub: string | undefined;
};

export function emptyHubState(): HubState {
  return { designatedHub: undefined };
}

export function designateHub(
  state: HubState,
  deviceId: string,
): Result<HubState, "hub-already-designated"> {
  if (state.designatedHub !== undefined && state.designatedHub !== deviceId) {
    return { ok: false, error: "hub-already-designated" };
  }
  return { ok: true, value: { designatedHub: deviceId } };
}
